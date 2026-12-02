import { prisma } from "../../config/database";
import { CreateAdjustmentInput } from "./ledger.schema";
import { NotFoundError } from "../../utils/appError";
import { Prisma } from "@prisma/client";
import { Decimal } from "decimal.js";

export class LedgerService {
  static async recalculateFarmerLedger(
    farmerId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<Decimal> {
    const db = tx ?? prisma;

    const farmer = await db.farmer.findUnique({
      where: { id: farmerId },
      select: { openingBalance: true },
    });
    if (!farmer) return new Decimal(0);

    const entries = await db.ledgerEntry.findMany({
      where: { partyType: "FARMER", farmerId },
      orderBy: [
        { transactionDate: "asc" },
        { createdAt: "asc" },
        { id: "asc" },
      ],
    });

    const hasOpeningMigration = entries.some(
      (e) =>
        e.referenceType === "ADJUSTMENT" &&
        e.description.toLowerCase().includes("opening balance"),
    );

    let currentBalance = hasOpeningMigration
      ? new Decimal(0)
      : new Decimal(farmer.openingBalance.toString());

    for (const entry of entries) {
      const amt = new Decimal(entry.amount.toString());
      if (entry.entryType === "CREDIT") {
        currentBalance = currentBalance.plus(amt);
      } else {
        currentBalance = currentBalance.minus(amt);
      }

      const currentStored = new Decimal(entry.balanceAfter.toString());
      if (!currentStored.equals(currentBalance)) {
        await db.ledgerEntry.update({
          where: { id: entry.id },
          data: { balanceAfter: new Prisma.Decimal(currentBalance.toNumber()) },
        });
      }
    }

    return currentBalance;
  }

  /**
   * Recalculates all running balances for a rice mill's ledger in chronological order.
   * Ensures that balanceAfter on every entry is exact, and returns the current closing balance.
   */
  static async recalculateMillLedger(
    millId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<Decimal> {
    const db = tx ?? prisma;

    const mill = await db.riceMill.findUnique({
      where: { id: millId },
      select: { openingBalance: true },
    });
    if (!mill) return new Decimal(0);

    const entries = await db.ledgerEntry.findMany({
      where: { partyType: "RICE_MILL", millId },
      orderBy: [
        { transactionDate: "asc" },
        { createdAt: "asc" },
        { id: "asc" },
      ],
    });

    const hasOpeningMigration = entries.some(
      (e) =>
        e.referenceType === "ADJUSTMENT" &&
        e.description.toLowerCase().includes("opening balance"),
    );

    let currentBalance = hasOpeningMigration
      ? new Decimal(0)
      : new Decimal(mill.openingBalance.toString());

    for (const entry of entries) {
      const amt = new Decimal(entry.amount.toString());
      // For Mill: DEBIT is receivable (we billed mill for delivered paddy), CREDIT is payment received
      if (entry.entryType === "DEBIT") {
        currentBalance = currentBalance.plus(amt);
      } else {
        currentBalance = currentBalance.minus(amt);
      }

      const currentStored = new Decimal(entry.balanceAfter.toString());
      if (!currentStored.equals(currentBalance)) {
        await db.ledgerEntry.update({
          where: { id: entry.id },
          data: { balanceAfter: new Prisma.Decimal(currentBalance.toNumber()) },
        });
      }
    }

    return currentBalance;
  }

  /**
   * Complete date-wise Farmer Account Statement with Period Opening & Closing Balances
   */
  static async getFarmerStatement(
    farmerId: string,
    fromDate?: string,
    toDate?: string,
  ) {
    const farmer = await prisma.farmer.findUnique({
      where: { id: farmerId },
      include: {
        _count: {
          select: { purchases: true, advances: true, harvesterJobs: true },
        },
      },
    });

    if (!farmer) {
      throw new NotFoundError("Farmer not found");
    }

    const startDate = fromDate ? new Date(fromDate) : undefined;
    const endDate = toDate ? new Date(toDate) : undefined;

    const allFarmerEntries = await prisma.ledgerEntry.findMany({
      where: { partyType: "FARMER", farmerId },
      select: { referenceType: true, description: true },
    });
    const hasOpeningMigration = allFarmerEntries.some(
      (e) =>
        e.referenceType === "ADJUSTMENT" &&
        e.description.toLowerCase().includes("opening balance"),
    );

    let periodOpeningBalance = hasOpeningMigration
      ? new Decimal(0)
      : new Decimal(farmer.openingBalance.toString());

    if (startDate) {
      const priorEntries = await prisma.ledgerEntry.findMany({
        where: {
          partyType: "FARMER",
          farmerId,
          transactionDate: { lt: startDate },
        },
        orderBy: [
          { transactionDate: "asc" },
          { createdAt: "asc" },
          { id: "asc" },
        ],
      });

      for (const entry of priorEntries) {
        const amt = new Decimal(entry.amount.toString());
        // For farmers: CREDIT increases liability (we owe them), DEBIT decreases it (paid/deducted)
        if (entry.entryType === "CREDIT") {
          periodOpeningBalance = periodOpeningBalance.plus(amt);
        } else {
          periodOpeningBalance = periodOpeningBalance.minus(amt);
        }
      }
    }

    // 2. Fetch all entries within the requested period
    const periodEntries = await prisma.ledgerEntry.findMany({
      where: {
        partyType: "FARMER",
        farmerId,
        ...(startDate || endDate
          ? {
              transactionDate: {
                ...(startDate ? { gte: startDate } : {}),
                ...(endDate ? { lte: endDate } : {}),
              },
            }
          : {}),
      },
      orderBy: { transactionDate: "asc" },
    });

    // 3. Build line items with running balance
    let currentBalance = new Decimal(periodOpeningBalance);
    let totalDebitInPeriod = new Decimal(0);
    let totalCreditInPeriod = new Decimal(0);

    const lineItems = periodEntries.map((entry) => {
      const amt = new Decimal(entry.amount.toString());
      if (entry.entryType === "CREDIT") {
        currentBalance = currentBalance.plus(amt);
        totalCreditInPeriod = totalCreditInPeriod.plus(amt);
      } else {
        currentBalance = currentBalance.minus(amt);
        totalDebitInPeriod = totalDebitInPeriod.plus(amt);
      }

      return {
        id: entry.id,
        date: entry.transactionDate,
        referenceType: entry.referenceType,
        referenceId: entry.referenceId,
        description: entry.description,
        debit: entry.entryType === "DEBIT" ? amt.toNumber() : 0,
        credit: entry.entryType === "CREDIT" ? amt.toNumber() : 0,
        runningBalance: currentBalance.toNumber(),
      };
    });

    return {
      party: {
        id: farmer.id,
        code: farmer.code,
        name: farmer.name,
        phone: farmer.phone,
        locality: farmer.locality,
      },
      period: {
        fromDate: startDate ? startDate.toISOString() : null,
        toDate: endDate ? endDate.toISOString() : null,
      },
      summary: {
        initialSystemOpeningBalance: Number(farmer.openingBalance),
        periodOpeningBalance: periodOpeningBalance.toNumber(),
        totalDebitInPeriod: totalDebitInPeriod.toNumber(),
        totalCreditInPeriod: totalCreditInPeriod.toNumber(),
        closingBalance: currentBalance.toNumber(),
        netStatus: currentBalance.greaterThanOrEqualTo(0)
          ? "PAYABLE_TO_FARMER"
          : "RECEIVABLE_FROM_FARMER",
      },
      lineItems,
    };
  }

  /**
   * Complete date-wise Rice Mill Account Statement with Period Opening & Closing Balances
   */
  static async getMillStatement(
    millId: string,
    fromDate?: string,
    toDate?: string,
  ) {
    const mill = await prisma.riceMill.findUnique({
      where: { id: millId },
      include: {
        _count: {
          select: { dispatches: true, settlements: true, contracts: true },
        },
      },
    });

    if (!mill) {
      throw new NotFoundError("Rice mill not found");
    }

    const startDate = fromDate ? new Date(fromDate) : undefined;
    const endDate = toDate ? new Date(toDate) : undefined;

    const allMillEntries = await prisma.ledgerEntry.findMany({
      where: { partyType: "RICE_MILL", millId },
      select: { referenceType: true, description: true },
    });
    const hasOpeningMigration = allMillEntries.some(
      (e) =>
        e.referenceType === "ADJUSTMENT" &&
        e.description.toLowerCase().includes("opening balance"),
    );

    // 1. Calculate Period Opening Balance (all transactions before `fromDate`)
    let periodOpeningBalance = hasOpeningMigration
      ? new Decimal(0)
      : new Decimal(mill.openingBalance.toString());

    if (startDate) {
      const priorEntries = await prisma.ledgerEntry.findMany({
        where: {
          partyType: "RICE_MILL",
          millId,
          transactionDate: { lt: startDate },
        },
        orderBy: [
          { transactionDate: "asc" },
          { createdAt: "asc" },
          { id: "asc" },
        ],
      });

      for (const entry of priorEntries) {
        const amt = new Decimal(entry.amount.toString());
        // For mills: DEBIT increases receivable (mill owes us for paddy), CREDIT decreases it (mill paid us)
        if (entry.entryType === "DEBIT") {
          periodOpeningBalance = periodOpeningBalance.plus(amt);
        } else {
          periodOpeningBalance = periodOpeningBalance.minus(amt);
        }
      }
    }

    // 2. Fetch all entries within the requested period
    const periodEntries = await prisma.ledgerEntry.findMany({
      where: {
        partyType: "RICE_MILL",
        millId,
        ...(startDate || endDate
          ? {
              transactionDate: {
                ...(startDate ? { gte: startDate } : {}),
                ...(endDate ? { lte: endDate } : {}),
              },
            }
          : {}),
      },
      orderBy: { transactionDate: "asc" },
    });

    // 3. Build line items with running balance
    let currentBalance = new Decimal(periodOpeningBalance);
    let totalDebitInPeriod = new Decimal(0);
    let totalCreditInPeriod = new Decimal(0);

    const lineItems = periodEntries.map((entry) => {
      const amt = new Decimal(entry.amount.toString());
      if (entry.entryType === "DEBIT") {
        currentBalance = currentBalance.plus(amt);
        totalDebitInPeriod = totalDebitInPeriod.plus(amt);
      } else {
        currentBalance = currentBalance.minus(amt);
        totalCreditInPeriod = totalCreditInPeriod.plus(amt);
      }

      return {
        id: entry.id,
        date: entry.transactionDate,
        referenceType: entry.referenceType,
        referenceId: entry.referenceId,
        description: entry.description,
        debit: entry.entryType === "DEBIT" ? amt.toNumber() : 0,
        credit: entry.entryType === "CREDIT" ? amt.toNumber() : 0,
        runningBalance: currentBalance.toNumber(),
      };
    });

    return {
      party: {
        id: mill.id,
        code: mill.code,
        name: mill.name,
        buyerType: mill.buyerType,
        contactPerson: mill.contactPerson,
        phone: mill.phone,
        location: mill.location,
      },
      period: {
        fromDate: startDate ? startDate.toISOString() : null,
        toDate: endDate ? endDate.toISOString() : null,
      },
      summary: {
        initialSystemOpeningBalance: Number(mill.openingBalance),
        periodOpeningBalance: periodOpeningBalance.toNumber(),
        totalDebitInPeriod: totalDebitInPeriod.toNumber(), // Total billed to mill
        totalCreditInPeriod: totalCreditInPeriod.toNumber(), // Total payments received
        closingBalance: currentBalance.toNumber(),
        netStatus: currentBalance.greaterThanOrEqualTo(0)
          ? "RECEIVABLE_FROM_MILL"
          : "ADVANCE_FROM_MILL",
      },
      lineItems,
    };
  }

  /**
   * Summary overview of every Farmer's net financial balance
   */
  static async getAllFarmersLedgerSummary() {
    const farmers = await prisma.farmer.findMany({
      orderBy: { name: "asc" },
      include: {
        purchases: {
          select: { netWeightKg: true, totalAmount: true },
        },
        advances: {
          select: { amount: true },
        },
        harvesterJobs: {
          where: { chargeHandling: "FARMER_DEDUCTION" },
          select: { totalCharge: true },
        },
        payments: {
          select: { amount: true },
        },
      },
    });

    const summary = [];

    for (const f of farmers) {
      let totalPaddyKg = new Decimal(0);
      let totalPaddyNpr = new Decimal(0);
      for (const p of f.purchases) {
        totalPaddyKg = totalPaddyKg.plus(p.netWeightKg.toString());
        totalPaddyNpr = totalPaddyNpr.plus(p.totalAmount.toString());
      }

      let totalAdvancesNpr = new Decimal(0);
      for (const a of f.advances) {
        totalAdvancesNpr = totalAdvancesNpr.plus(a.amount.toString());
      }

      let totalDirectPaymentsNpr = new Decimal(0);
      for (const pay of f.payments) {
        totalDirectPaymentsNpr = totalDirectPaymentsNpr.plus(
          pay.amount.toString(),
        );
      }
      const totalPaidNpr = totalDirectPaymentsNpr.plus(totalAdvancesNpr);

      let totalHarvesterCutsNpr = new Decimal(0);
      for (const h of f.harvesterJobs) {
        totalHarvesterCutsNpr = totalHarvesterCutsNpr.plus(
          h.totalCharge.toString(),
        );
      }

      // Fetch latest running balance from Ledger
      const latestEntry = await prisma.ledgerEntry.findFirst({
        where: { partyType: "FARMER", farmerId: f.id },
        orderBy: [
          { transactionDate: "desc" },
          { createdAt: "desc" },
          { id: "desc" },
        ],
      });

      const currentBalance = latestEntry
        ? Number(latestEntry.balanceAfter)
        : Number(f.openingBalance);

      const remainingDueNpr = currentBalance > 0.01 ? currentBalance : 0;
      let paymentStatus: "CLEARED" | "PARTIAL" | "UNPAID" | "ADVANCE";
      if (Math.abs(currentBalance) <= 0.01) {
        paymentStatus = "CLEARED";
      } else if (currentBalance > 0.01) {
        paymentStatus = totalPaidNpr.greaterThan(0) ? "PARTIAL" : "UNPAID";
      } else {
        paymentStatus = "ADVANCE";
      }

      summary.push({
        farmerId: f.id,
        code: f.code,
        name: f.name,
        phone: f.phone,
        locality: f.locality,
        openingBalance: Number(f.openingBalance),
        totalPurchasedKg: totalPaddyKg.toNumber(),
        totalPurchasedAmountNpr: totalPaddyNpr.toNumber(),
        totalAdvancesNpr: totalAdvancesNpr.toNumber(),
        totalPaidNpr: totalPaidNpr.toNumber(),
        remainingDueNpr,
        totalHarvesterDeductionsNpr: totalHarvesterCutsNpr.toNumber(),
        currentNetBalance: currentBalance,
        status: currentBalance >= 0 ? "PAYABLE" : "ADVANCE_RECEIVABLE",
        paymentStatus,
      });
    }

    return summary;
  }

  /**
   * Summary overview of every Mill's net receivables and transit metrics
   */
  static async getAllMillsLedgerSummary() {
    const mills = await prisma.riceMill.findMany({
      orderBy: { name: "asc" },
      include: {
        dispatches: {
          select: { netWeightKg: true, status: true },
        },
        settlements: {
          select: {
            finalAcceptedKg: true,
            shortageWeightKg: true,
            grossSettlementNpr: true,
            totalDeductionsNpr: true,
            netPayableByMill: true,
          },
        },
        payments: {
          select: { amount: true },
        },
      },
    });

    const summary = [];

    for (const m of mills) {
      let totalDispatchedKg = new Decimal(0);
      for (const d of m.dispatches) {
        totalDispatchedKg = totalDispatchedKg.plus(d.netWeightKg.toString());
      }

      let totalAcceptedKg = new Decimal(0);
      let totalShortageKg = new Decimal(0);
      let totalNetSettlementNpr = new Decimal(0);
      let totalSideCutsNpr = new Decimal(0);

      for (const s of m.settlements) {
        totalAcceptedKg = totalAcceptedKg.plus(s.finalAcceptedKg.toString());
        totalShortageKg = totalShortageKg.plus(s.shortageWeightKg.toString());
        totalNetSettlementNpr = totalNetSettlementNpr.plus(
          s.netPayableByMill.toString(),
        );
        totalSideCutsNpr = totalSideCutsNpr.plus(
          s.totalDeductionsNpr.toString(),
        );
      }

      let totalReceivedNpr = new Decimal(0);
      for (const pay of m.payments) {
        totalReceivedNpr = totalReceivedNpr.plus(pay.amount.toString());
      }

      const latestEntry = await prisma.ledgerEntry.findFirst({
        where: { partyType: "RICE_MILL", millId: m.id },
        orderBy: [
          { transactionDate: "desc" },
          { createdAt: "desc" },
          { id: "desc" },
        ],
      });

      const currentBalance = latestEntry
        ? Number(latestEntry.balanceAfter)
        : Number(m.openingBalance);

      const remainingDueNpr = currentBalance > 0.01 ? currentBalance : 0;
      let paymentStatus: "CLEARED" | "PARTIAL" | "UNPAID" | "ADVANCE_DEPOSIT";
      if (Math.abs(currentBalance) <= 0.01) {
        paymentStatus = "CLEARED";
      } else if (currentBalance > 0.01) {
        paymentStatus = totalReceivedNpr.greaterThan(0) ? "PARTIAL" : "UNPAID";
      } else {
        paymentStatus = "ADVANCE_DEPOSIT";
      }

      summary.push({
        millId: m.id,
        code: m.code,
        name: m.name,
        buyerType: m.buyerType,
        phone: m.phone,
        location: m.location,
        openingBalance: Number(m.openingBalance),
        dispatchesCount: m.dispatches.length,
        totalDispatchedKg: totalDispatchedKg.toNumber(),
        totalAcceptedKg: totalAcceptedKg.toNumber(),
        totalTransitLossKg: totalShortageKg.toNumber(),
        totalSideCutsNpr: totalSideCutsNpr.toNumber(),
        totalBilledNpr: totalNetSettlementNpr.toNumber(),
        totalReceivedNpr: totalReceivedNpr.toNumber(),
        remainingDueNpr,
        currentReceivable: currentBalance,
        status: currentBalance >= 0 ? "RECEIVABLE" : "ADVANCE_DEPOSIT",
        paymentStatus,
      });
    }

    return summary;
  }

  /**
   * Post a controlled manual journal adjustment directly into a ledger
   */
  static async createAdjustment(input: CreateAdjustmentInput, userId: string) {
    const entryDate = input.date ? new Date(input.date) : new Date();

    return prisma.$transaction(async (tx) => {
      let initialBalance = new Prisma.Decimal(0);

      if (input.partyType === "FARMER") {
        const farmer = await tx.farmer.findUnique({
          where: { id: input.partyId },
        });
        if (!farmer) throw new NotFoundError("Farmer not found");
        initialBalance = new Prisma.Decimal(farmer.openingBalance);
      } else {
        const mill = await tx.riceMill.findUnique({
          where: { id: input.partyId },
        });
        if (!mill) throw new NotFoundError("Rice mill not found");
        initialBalance = new Prisma.Decimal(mill.openingBalance);
      }

      const lastEntry = await tx.ledgerEntry.findFirst({
        where:
          input.partyType === "FARMER"
            ? { farmerId: input.partyId }
            : { millId: input.partyId },
        orderBy: { transactionDate: "desc" },
      });

      const prevBalance = lastEntry
        ? new Decimal(lastEntry.balanceAfter.toString())
        : new Decimal(initialBalance.toString());
      const adjustmentAmount = new Decimal(input.amount);

      let newBalance: Decimal;
      if (input.partyType === "FARMER") {
        // For Farmer: Credit increases payable, Debit decreases payable
        newBalance =
          input.entryType === "CREDIT"
            ? prevBalance.plus(adjustmentAmount)
            : prevBalance.minus(adjustmentAmount);
      } else {
        // For Mill: Debit increases receivable, Credit decreases receivable
        newBalance =
          input.entryType === "DEBIT"
            ? prevBalance.plus(adjustmentAmount)
            : prevBalance.minus(adjustmentAmount);
      }

      const entry = await tx.ledgerEntry.create({
        data: {
          partyType: input.partyType,
          farmerId: input.partyType === "FARMER" ? input.partyId : null,
          millId: input.partyType === "RICE_MILL" ? input.partyId : null,
          transactionDate: entryDate,
          entryType: input.entryType,
          amount: new Prisma.Decimal(adjustmentAmount.toNumber()),
          balanceAfter: new Prisma.Decimal(newBalance.toNumber()),
          referenceType: "ADJUSTMENT",
          referenceId: userId,
          description: `Manual Adjustment: ${input.description}`,
        },
      });

      await tx.auditLog.create({
        data: {
          userId,
          action: "CREATE",
          entity: "LedgerEntry",
          entityId: entry.id,
          newValues: {
            partyType: input.partyType,
            partyId: input.partyId,
            entryType: input.entryType,
            amount: input.amount,
            description: input.description,
          },
        },
      });

      if (input.partyType === "FARMER") {
        await LedgerService.recalculateFarmerLedger(input.partyId, tx);
      } else {
        await LedgerService.recalculateMillLedger(input.partyId, tx);
      }

      return entry;
    });
  }

  /**
   * Master Company Statement (All-in-One Comprehensive Ledger)
   * Aggregates Paddy Purchases, Mill Dispatches/Sales, Mill Payments,
   * Farmer Payments & Advances, Business Expenses, and Harvester operations.
   */
  static async getCompanyMasterStatement(
    fromDate?: string,
    toDate?: string,
    search?: string
  ) {
    const dateFilter: { gte?: Date; lte?: Date } = {};
    if (fromDate) dateFilter.gte = new Date(fromDate);
    if (toDate) dateFilter.lte = new Date(toDate);
    const hasDate = Boolean(fromDate || toDate);

    // 1. Fetch Paddy Purchases
    const purchases = await prisma.paddyPurchase.findMany({
      where: hasDate ? { purchaseDate: dateFilter } : {},
      include: { farmer: true },
      orderBy: { purchaseDate: "desc" },
    });

    // 2. Fetch Dispatches
    const dispatches = await prisma.truckDispatch.findMany({
      where: hasDate ? { dispatchDate: dateFilter } : {},
      include: { mill: true, contract: true, settlement: true },
      orderBy: { dispatchDate: "desc" },
    });

    // 3. Fetch Payments
    const payments = await prisma.paymentTransaction.findMany({
      where: hasDate ? { paymentDate: dateFilter } : {},
      include: { farmer: true, mill: true },
      orderBy: { paymentDate: "desc" },
    });

    // 4. Fetch Farmer Advances
    const advances = await prisma.farmerAdvance.findMany({
      where: hasDate ? { date: dateFilter } : {},
      include: { farmer: true },
      orderBy: { date: "desc" },
    });

    // 5. Fetch Operating Expenses
    const expenses = await prisma.businessExpense.findMany({
      where: hasDate ? { expenseDate: dateFilter } : {},
      include: { category: true },
      orderBy: { expenseDate: "desc" },
    });

    // 6. Fetch Harvester Jobs
    const harvesterJobs = await prisma.harvesterWork.findMany({
      where: hasDate ? { workDate: dateFilter } : {},
      include: { farmer: true, machine: true },
      orderBy: { workDate: "desc" },
    });

    let totalPurchasesNpr = new Decimal(0);
    let totalSalesBilledNpr = new Decimal(0);
    let totalMillPaymentsReceivedNpr = new Decimal(0);
    let totalFarmerPaymentsPaidNpr = new Decimal(0);
    let totalFarmerAdvancesNpr = new Decimal(0);
    let totalOperatingExpensesNpr = new Decimal(0);
    let totalMiscIncomeNpr = new Decimal(0);
    let totalHarvesterRevenueNpr = new Decimal(0);

    const items: Array<{
      id: string;
      date: Date;
      category: string;
      title: string;
      partyName: string;
      partyType: string;
      description: string;
      inflow: number;
      outflow: number;
      amount: number;
    }> = [];

    // Purchases
    for (const p of purchases) {
      const amt = new Decimal(p.totalAmount.toString());
      totalPurchasesNpr = totalPurchasesNpr.plus(amt);
      const isSackOnly = p.rateUnit === "SACK" || Number(p.netWeightKg) <= 0;
      items.push({
        id: `PCH-${p.id}`,
        date: p.purchaseDate,
        category: "PURCHASE",
        title: `Paddy Purchase (${p.purchaseNumber})`,
        partyName: p.farmer.name,
        partyType: "FARMER",
        description: isSackOnly
          ? `${p.sackCount} sacks (${p.variety ?? "Paddy"}) @ NPR ${p.rate}/SACK`
          : `${p.sackCount} sacks, Net ${p.netWeightKg} kg (${p.variety ?? "Paddy"}) @ NPR ${p.rate}/${p.rateUnit}`,
        inflow: 0,
        outflow: 0,
        amount: amt.toNumber(),
      });
    }

    // Dispatches
    for (const d of dispatches) {
      let billed = new Decimal(0);
      let rateDesc = '';
      if (d.settlement) {
        billed = new Decimal(d.settlement.netPayableByMill.toString());
        rateDesc = `@ NPR ${d.settlement.millRate}/${d.settlement.millRateUnit} (Settled)`;
      } else if (d.contract) {
        const rate = new Decimal(d.contract.ratePerKg.toString());
        const netKg = d.netWeightKg ? new Decimal(d.netWeightKg.toString()) : new Decimal(0);
        billed = netKg.times(rate);
        rateDesc = `@ NPR ${rate}/kg (Contract)`;
      } else {
        rateDesc = `(Pending Settlement)`;
      }

      totalSalesBilledNpr = totalSalesBilledNpr.plus(billed);
      items.push({
        id: `DSP-${d.id}`,
        date: d.dispatchDate,
        category: "MILL_DISPATCH",
        title: `Paddy Dispatch (${d.dispatchNumber})`,
        partyName: d.mill.name,
        partyType: "RICE_MILL",
        description: `Truck ${d.truckNumber}, Net ${d.netWeightKg ?? 0} kg ${rateDesc}`,
        inflow: 0,
        outflow: 0,
        amount: billed.toNumber(),
      });
    }

    // Payments
    for (const py of payments) {
      const amt = new Decimal(py.amount.toString());
      if (py.partyType === "RICE_MILL") {
        totalMillPaymentsReceivedNpr = totalMillPaymentsReceivedNpr.plus(amt);
        items.push({
          id: `PAY-${py.id}`,
          date: py.paymentDate,
          category: "MILL_PAYMENT",
          title: `Mill Payment Received (${py.voucherNumber})`,
          partyName: py.mill?.name ?? "Rice Mill",
          partyType: "RICE_MILL",
          description: `Received via ${py.paymentMode}${py.referenceNumber ? ` (Ref: ${py.referenceNumber})` : ""}${py.notes ? ` - ${py.notes}` : ""}`,
          inflow: amt.toNumber(),
          outflow: 0,
          amount: amt.toNumber(),
        });
      } else {
        totalFarmerPaymentsPaidNpr = totalFarmerPaymentsPaidNpr.plus(amt);
        items.push({
          id: `PAY-${py.id}`,
          date: py.paymentDate,
          category: "FARMER_PAYMENT",
          title: `Payment to Farmer (${py.voucherNumber})`,
          partyName: py.farmer?.name ?? "Farmer",
          partyType: "FARMER",
          description: `Paid via ${py.paymentMode}${py.referenceNumber ? ` (Ref: ${py.referenceNumber})` : ""}${py.notes ? ` - ${py.notes}` : ""}`,
          inflow: 0,
          outflow: amt.toNumber(),
          amount: amt.toNumber(),
        });
      }
    }

    // Farmer Advances
    for (const a of advances) {
      const amt = new Decimal(a.amount.toString());
      totalFarmerAdvancesNpr = totalFarmerAdvancesNpr.plus(amt);
      items.push({
        id: `ADV-${a.id}`,
        date: a.date,
        category: "FARMER_ADVANCE",
        title: `Advance Given to Farmer`,
        partyName: a.farmer.name,
        partyType: "FARMER",
        description: `Advance cash payment${a.notes ? ` - ${a.notes}` : ""}`,
        inflow: 0,
        outflow: amt.toNumber(),
        amount: amt.toNumber(),
      });
    }

    // Business Expenses & Misc Money Received
    for (const e of expenses) {
      const amt = new Decimal(e.amount.toString());
      const isIncome = e.entryType === "INCOME";
      if (isIncome) {
        totalMiscIncomeNpr = totalMiscIncomeNpr.plus(amt);
        items.push({
          id: `INC-${e.id}`,
          date: e.expenseDate,
          category: "MISC_INCOME",
          title: `Money Received (${e.category.name})`,
          partyName: e.paidTo || e.category.name,
          partyType: "INCOME",
          description: `${e.notes || e.category.name}${e.paidTo ? ` (From: ${e.paidTo})` : ""}`,
          inflow: amt.toNumber(),
          outflow: 0,
          amount: amt.toNumber(),
        });
      } else {
        totalOperatingExpensesNpr = totalOperatingExpensesNpr.plus(amt);
        items.push({
          id: `EXP-${e.id}`,
          date: e.expenseDate,
          category: "EXPENSE",
          title: `Business Expense (${e.category.name})`,
          partyName: e.paidTo || e.category.name,
          partyType: "EXPENSE",
          description: `${e.notes || e.category.name}${e.paidTo ? ` (Paid to: ${e.paidTo})` : ""}`,
          inflow: 0,
          outflow: amt.toNumber(),
          amount: amt.toNumber(),
        });
      }
    }

    // Harvester Jobs
    for (const h of harvesterJobs) {
      const charge = new Decimal(h.totalCharge.toString());
      totalHarvesterRevenueNpr = totalHarvesterRevenueNpr.plus(charge);
      items.push({
        id: `HRV-${h.id}`,
        date: h.workDate,
        category: "HARVESTER",
        title: `Harvester Service (${h.machine.name})`,
        partyName: h.farmer.name,
        partyType: "HARVESTER",
        description: `${h.durationMinutes ?? h.workQuantity} mins harvest${h.landArea ? ` (${h.landArea})` : ""} - Handling: ${h.chargeHandling}`,
        inflow: h.chargeHandling === "FARMER_DEDUCTION" ? 0 : charge.toNumber(),
        outflow: 0,
        amount: charge.toNumber(),
      });
    }

    // Sort chronologically ascending to compute running cash balance
    items.sort((a, b) => a.date.getTime() - b.date.getTime());

    let runningCash = new Decimal(0);
    const sortedWithBalance = items.map((item) => {
      if (item.inflow > 0) {
        runningCash = runningCash.plus(item.inflow);
      }
      if (item.outflow > 0) {
        runningCash = runningCash.minus(item.outflow);
      }
      return {
        ...item,
        runningBalance: runningCash.toNumber(),
      };
    });

    // If search filter provided, filter the results
    let finalItems = sortedWithBalance;
    if (search && search.trim()) {
      const q = search.toLowerCase().trim();
      finalItems = finalItems.filter(
        (i) =>
          i.title.toLowerCase().includes(q) ||
          i.partyName.toLowerCase().includes(q) ||
          i.description.toLowerCase().includes(q) ||
          i.category.toLowerCase().includes(q)
      );
    }

    // Sort descending for display (most recent first)
    finalItems.reverse();

    const netCashFlow = totalMillPaymentsReceivedNpr
      .plus(totalMiscIncomeNpr)
      .plus(totalHarvesterRevenueNpr)
      .minus(totalFarmerPaymentsPaidNpr)
      .minus(totalFarmerAdvancesNpr)
      .minus(totalOperatingExpensesNpr);

    const netGrossProfit = totalSalesBilledNpr
      .plus(totalMiscIncomeNpr)
      .minus(totalPurchasesNpr)
      .minus(totalOperatingExpensesNpr);

    return {
      summary: {
        totalPurchasesNpr: totalPurchasesNpr.toNumber(),
        totalSalesBilledNpr: totalSalesBilledNpr.toNumber(),
        totalMillPaymentsReceivedNpr: totalMillPaymentsReceivedNpr.toNumber(),
        totalFarmerPaymentsPaidNpr: totalFarmerPaymentsPaidNpr.toNumber(),
        totalFarmerAdvancesNpr: totalFarmerAdvancesNpr.toNumber(),
        totalOperatingExpensesNpr: totalOperatingExpensesNpr.toNumber(),
        totalMiscIncomeNpr: totalMiscIncomeNpr.toNumber(),
        totalHarvesterRevenueNpr: totalHarvesterRevenueNpr.toNumber(),
        netCashFlowNpr: netCashFlow.toNumber(),
        netGrossProfitNpr: netGrossProfit.toNumber(),
        totalTransactionsCount: items.length,
      },
      items: finalItems,
    };
  }
}
