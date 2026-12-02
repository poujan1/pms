import { prisma } from '../../config/database';
import { Decimal } from 'decimal.js';
import { LedgerService } from '../ledger/ledger.service';

export class ReportService {
  static async getDashboardSummary() {
    // 1. Simple Stock Status (No warehouse lot tracing)
    // Total Purchased - Total Sold/Dispatched = Remaining Paddy
    const purchases = await prisma.paddyPurchase.findMany({
      select: { netWeightKg: true, totalAmount: true },
    });
    let totalPurchasedKg = new Decimal(0);
    let totalPurchaseCostNpr = new Decimal(0);
    for (const p of purchases) {
      totalPurchasedKg = totalPurchasedKg.plus(p.netWeightKg.toString());
      totalPurchaseCostNpr = totalPurchaseCostNpr.plus(p.totalAmount.toString());
    }

    // 2. All Dispatches (Sold / Dispatched & In-Transit + Logistics Expenses)
    const dispatches = await prisma.truckDispatch.findMany({
      select: {
        netWeightKg: true,
        status: true,
        transportCost: true,
        loadingLaborCost: true,
        otherExpenses: true,
      },
    });
    let totalDispatchedKg = new Decimal(0);
    let totalInTransitKg = new Decimal(0);
    let totalDispatchExpensesNpr = new Decimal(0);
    for (const d of dispatches) {
      const net = new Decimal(d.netWeightKg.toString());
      totalDispatchedKg = totalDispatchedKg.plus(net);
      if (d.status === 'IN_TRANSIT') {
        totalInTransitKg = totalInTransitKg.plus(net);
      }
      totalDispatchExpensesNpr = totalDispatchExpensesNpr
        .plus(d.transportCost.toString())
        .plus(d.loadingLaborCost.toString())
        .plus(d.otherExpenses.toString());
    }

    const totalRemainingKg = Decimal.max(0, totalPurchasedKg.minus(totalDispatchedKg));

    // 3. Mill Settlement Totals
    const settlements = await prisma.millSettlement.findMany({
      select: {
        netPayableByMill: true,
        shortageWeightKg: true,
        finalAcceptedKg: true,
      },
    });
    let totalMillSettlementNpr = new Decimal(0);
    let totalShortageKg = new Decimal(0);
    let totalAcceptedByMillsKg = new Decimal(0);

    for (const s of settlements) {
      totalMillSettlementNpr = totalMillSettlementNpr.plus(s.netPayableByMill.toString());
      totalShortageKg = totalShortageKg.plus(s.shortageWeightKg.toString());
      totalAcceptedByMillsKg = totalAcceptedByMillsKg.plus(s.finalAcceptedKg.toString());
    }

    // 4. Total Expenses vs Miscellaneous Money Received
    const expenses = await prisma.businessExpense.findMany({
      select: { amount: true, entryType: true },
    });
    let totalOperatingExpensesNpr = new Decimal(0);
    let totalMiscIncomeNpr = new Decimal(0);
    for (const e of expenses) {
      if (e.entryType === 'INCOME') {
        totalMiscIncomeNpr = totalMiscIncomeNpr.plus(e.amount.toString());
      } else {
        totalOperatingExpensesNpr = totalOperatingExpensesNpr.plus(e.amount.toString());
      }
    }

    // 6. Outstanding Farmer Liabilities & Mill Receivables
    const farmersSummary = await LedgerService.getAllFarmersLedgerSummary();
    let totalFarmerPurchasesNpr = new Decimal(0);
    let totalFarmerPaidNpr = new Decimal(0);
    let totalFarmerRemainingDueNpr = new Decimal(0);
    let totalFarmerAdvancesNpr = new Decimal(0);
    let clearedFarmersCount = 0;
    let unpaidFarmersCount = 0;
    let advanceFarmersCount = 0;

    for (const f of farmersSummary) {
      totalFarmerPurchasesNpr = totalFarmerPurchasesNpr.plus(f.totalPurchasedAmountNpr);
      totalFarmerPaidNpr = totalFarmerPaidNpr.plus(f.totalPaidNpr);
      if (f.paymentStatus === 'CLEARED') {
        clearedFarmersCount++;
      } else if (f.paymentStatus === 'ADVANCE') {
        advanceFarmersCount++;
        totalFarmerAdvancesNpr = totalFarmerAdvancesNpr.plus(Math.abs(f.currentNetBalance));
      } else {
        unpaidFarmersCount++;
        totalFarmerRemainingDueNpr = totalFarmerRemainingDueNpr.plus(f.remainingDueNpr);
      }
    }

    // Use exact same logic as Mill Ledger Summary (includes opening balances + chronological recalculation)
    const millsSummary = await LedgerService.getAllMillsLedgerSummary();
    let totalMillReceivableNpr = new Decimal(0);
    for (const m of millsSummary) {
      const due = m.remainingDueNpr > 0 ? m.remainingDueNpr : (m.currentReceivable > 0 ? m.currentReceivable : 0);
      if (due > 0) {
        totalMillReceivableNpr = totalMillReceivableNpr.plus(due);
      }
    }

    return {
      inventory: {
        totalPurchasedKg: totalPurchasedKg.toNumber(),
        totalDispatchedKg: totalDispatchedKg.toNumber(),
        totalInWarehouseKg: totalRemainingKg.toNumber(),
        totalInTransitKg: totalInTransitKg.toNumber(),
        totalAcceptedByMillsKg: totalAcceptedByMillsKg.toNumber(),
        totalShortageKg: totalShortageKg.toNumber(),
      },
      financials: {
        totalPurchaseCostNpr: totalPurchaseCostNpr.toNumber(),
        totalMillRevenueNpr: totalMillSettlementNpr.toNumber(),
        totalOperatingExpensesNpr: totalOperatingExpensesNpr.toNumber(),
        totalMiscIncomeNpr: totalMiscIncomeNpr.toNumber(),
        totalDispatchExpensesNpr: totalDispatchExpensesNpr.toNumber(),
        totalFarmerLiabilitiesNpr: totalFarmerRemainingDueNpr.toNumber(),
        totalMillReceivablesNpr: totalMillReceivableNpr.toNumber(),
      },
      farmerPayments: {
        totalFarmerPurchasesNpr: totalFarmerPurchasesNpr.toNumber(),
        totalFarmerPaidNpr: totalFarmerPaidNpr.toNumber(),
        totalFarmerRemainingDueNpr: totalFarmerRemainingDueNpr.toNumber(),
        totalFarmerAdvancesNpr: totalFarmerAdvancesNpr.toNumber(),
        clearedFarmersCount,
        unpaidFarmersCount,
        advanceFarmersCount,
        totalFarmersCount: farmersSummary.length,
      },
    };
  }

  static async getDispatchProfitLoss(dispatchId: string) {
    const dispatch = await prisma.truckDispatch.findUnique({
      where: { id: dispatchId },
      include: {
        mill: true,
        settlement: {
          include: { deductions: true },
        },
        allocations: {
          include: {
            lot: {
              include: {
                purchase: {
                  include: { farmer: true },
                },
              },
            },
          },
        },
      },
    });

    if (!dispatch) {
      throw new Error('Dispatch not found');
    }

    // 1. Calculate Procurement Cost of the allocated grain
    let totalPaddyPurchaseCost = new Decimal(0);
    const lotBreakdown = [];

    for (const alloc of dispatch.allocations) {
      const purchase = alloc.lot.purchase;
      const allocatedKg = new Decimal(alloc.allocatedKg.toString());
      const rate = new Decimal(purchase.rate.toString());
      const effectiveRatePerKg =
        purchase.rateUnit === 'QUINTAL'
          ? rate.dividedBy(100)
          : purchase.rateUnit === 'MAN'
            ? rate.dividedBy(40)
            : rate;
      const costForThisAlloc = allocatedKg.times(effectiveRatePerKg);

      totalPaddyPurchaseCost = totalPaddyPurchaseCost.plus(costForThisAlloc);

      lotBreakdown.push({
        lotNumber: alloc.lot.lotNumber,
        farmerName: purchase.farmer.name,
        allocatedKg: allocatedKg.toNumber(),
        purchaseRatePerKg: effectiveRatePerKg.toNumber(),
        procurementCost: costForThisAlloc.toDecimalPlaces(2).toNumber(),
      });
    }

    // 2. Logistics & Handling Cost
    const transportCost = new Decimal(dispatch.transportCost.toString());
    const laborCost = new Decimal(dispatch.loadingLaborCost.toString());
    const otherCost = new Decimal(dispatch.otherExpenses.toString());
    const totalDispatchExpenses = transportCost.plus(laborCost).plus(otherCost);

    // 3. Mill Revenue & Deductions (if settled)
    let millRevenue = new Decimal(0);
    let totalMillDeductions = new Decimal(0);
    let netSettlementNpr = new Decimal(0);
    let shortageKg = new Decimal(0);

    if (dispatch.settlement) {
      millRevenue = new Decimal(dispatch.settlement.grossSettlementNpr.toString());
      totalMillDeductions = new Decimal(dispatch.settlement.totalDeductionsNpr.toString());
      netSettlementNpr = new Decimal(dispatch.settlement.netPayableByMill.toString());
      shortageKg = new Decimal(dispatch.settlement.shortageWeightKg.toString());
    }

    // 4. Profit & Loss Computation
    const totalCost = totalPaddyPurchaseCost.plus(totalDispatchExpenses);
    const grossProfit = dispatch.settlement ? netSettlementNpr.minus(totalPaddyPurchaseCost) : new Decimal(0);
    const netProfit = dispatch.settlement ? netSettlementNpr.minus(totalCost) : new Decimal(0);

    return {
      dispatchId: dispatch.id,
      dispatchNumber: dispatch.dispatchNumber,
      dispatchDate: dispatch.dispatchDate,
      truckNumber: dispatch.truckNumber,
      millName: dispatch.mill.name,
      status: dispatch.status,
      weights: {
        dispatchedNetKg: Number(dispatch.netWeightKg),
        receivedKg: dispatch.settlement ? Number(dispatch.settlement.receivedWeightKg) : null,
        acceptedKg: dispatch.settlement ? Number(dispatch.settlement.finalAcceptedKg) : null,
        shortageKg: shortageKg.toNumber(),
      },
      costs: {
        paddyPurchaseCost: totalPaddyPurchaseCost.toDecimalPlaces(2).toNumber(),
        transportCost: transportCost.toNumber(),
        laborCost: laborCost.toNumber(),
        otherCost: otherCost.toNumber(),
        totalExpenses: totalDispatchExpenses.toNumber(),
        totalCost: totalCost.toDecimalPlaces(2).toNumber(),
      },
      revenue: dispatch.settlement
        ? {
            millRate: Number(dispatch.settlement.millRate),
            millRateUnit: dispatch.settlement.millRateUnit,
            grossRevenue: millRevenue.toNumber(),
            totalDeductions: totalMillDeductions.toNumber(),
            netRevenue: netSettlementNpr.toNumber(),
            deductionsList: dispatch.settlement.deductions,
          }
        : null,
      profitability: dispatch.settlement
        ? {
            grossProfitNpr: grossProfit.toDecimalPlaces(2).toNumber(),
            netProfitNpr: netProfit.toDecimalPlaces(2).toNumber(),
            profitMarginPercent: netSettlementNpr.isZero()
              ? 0
              : netProfit.dividedBy(netSettlementNpr).times(100).toDecimalPlaces(2).toNumber(),
          }
        : null,
      lotAllocations: lotBreakdown,
    };
  }
}
