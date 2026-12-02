import { prisma } from '../../config/database';
import {
  CreateSettlementInput,
  DeductionItemInput,
  SettlementVarietyItemInput,
  UpdateSettlementInput,
} from './settlement.schema';
import { NotFoundError, ConflictError, BadRequestError } from '../../utils/appError';
import { Prisma, DeductionType, RateUnit } from '@prisma/client';
import { Decimal } from 'decimal.js';
import { calculatePurchaseAmount } from '../../utils/numberUtils';
import { LedgerService } from '../ledger/ledger.service';

interface ComputedSettlement {
  receivedWeightKg: number;
  shortageWeightKg: number;
  millRate: number;
  millRateUnit: RateUnit;
  finalAcceptedKg: number;
  grossSettlementNpr: number;
  totalDeductionsNpr: number;
  netPayableByMill: number;
  calculatedItems: {
    varietyName: string;
    sacksCount: number | null;
    receivedWeightKg: number;
    moistureCutType: DeductionType;
    moistureCutValue: number;
    moistureCutKg: number;
    acceptedWeightKg: number;
    rate: number;
    rateUnit: RateUnit;
    grossAmountNpr: number;
  }[];
  calculatedDeductions: {
    name: string;
    type: DeductionType;
    rateOrValue: number;
    impactInKg: number | null;
    impactInNpr: number;
  }[];
  ledgerDescriptionSuffix: string;
}

function computeMonetaryForKg(
  weightKg: Decimal,
  rate: Decimal | number,
  unit: RateUnit
): Decimal {
  return calculatePurchaseAmount(weightKg, rate, unit);
}

function computeSettlementTotals(params: {
  dispatchedNetKg: Decimal;
  receivedSacks: number;
  receivedWeightKgInput?: number;
  millRateInput?: number;
  millRateUnitInput: RateUnit;
  items: SettlementVarietyItemInput[];
  deductions: DeductionItemInput[];
}): ComputedSettlement {
  const {
    dispatchedNetKg,
    receivedSacks,
    receivedWeightKgInput,
    millRateInput,
    millRateUnitInput,
    items,
    deductions,
  } = params;

  const calculatedItems: ComputedSettlement['calculatedItems'] = [];
  const calculatedDeductions: ComputedSettlement['calculatedDeductions'] = [];

  let totalReceivedKg = new Decimal(0);
  let finalAcceptedKg = new Decimal(0);
  let grossSettlementNpr = new Decimal(0);
  let effectiveMillRate = millRateInput ?? 0;
  let effectiveMillRateUnit: RateUnit = millRateUnitInput;

  if (items.length > 0) {
    for (const item of items) {
      const itemRecvKg = new Decimal(item.receivedWeightKg);
      const cutVal = new Decimal(item.moistureCutValue ?? 0);

      let moistureCutKg = new Decimal(0);
      if (item.moistureCutType === 'PERCENTAGE_CUT') {
        moistureCutKg = itemRecvKg.times(cutVal).dividedBy(100);
      } else {
        moistureCutKg = cutVal;
      }

      const acceptedKg = itemRecvKg.minus(moistureCutKg);
      if (acceptedKg.isNegative()) {
        throw new BadRequestError(
          `Moisture cut exceeds received weight for variety "${item.varietyName}"`
        );
      }

      const itemGrossNpr = computeMonetaryForKg(
        acceptedKg,
        item.rate,
        item.rateUnit
      );

      totalReceivedKg = totalReceivedKg.plus(itemRecvKg);
      finalAcceptedKg = finalAcceptedKg.plus(acceptedKg);
      grossSettlementNpr = grossSettlementNpr.plus(itemGrossNpr);

      calculatedItems.push({
        varietyName: item.varietyName,
        sacksCount: item.sacksCount ?? null,
        receivedWeightKg: itemRecvKg.toDecimalPlaces(3).toNumber(),
        moistureCutType: item.moistureCutType as DeductionType,
        moistureCutValue: cutVal.toDecimalPlaces(2).toNumber(),
        moistureCutKg: moistureCutKg.toDecimalPlaces(3).toNumber(),
        acceptedWeightKg: acceptedKg.toDecimalPlaces(3).toNumber(),
        rate: item.rate,
        rateUnit: item.rateUnit,
        grossAmountNpr: itemGrossNpr.toDecimalPlaces(2).toNumber(),
      });
    }

    // Weighted average per-kg rate across varieties (or exact single variety rate)
    if (items.length === 1) {
      effectiveMillRate = items[0].rate;
      effectiveMillRateUnit = items[0].rateUnit;
    } else {
      effectiveMillRate = finalAcceptedKg.gt(0)
        ? grossSettlementNpr.dividedBy(finalAcceptedKg).toDecimalPlaces(2).toNumber()
        : 0;
      effectiveMillRateUnit = 'KG';
    }
  } else {
    if (receivedWeightKgInput === undefined || millRateInput === undefined) {
      throw new BadRequestError(
        'Either variety items or receivedWeightKg and millRate must be provided'
      );
    }
    totalReceivedKg = new Decimal(receivedWeightKgInput);
    finalAcceptedKg = new Decimal(receivedWeightKgInput);
    effectiveMillRate = millRateInput;
    effectiveMillRateUnit = millRateUnitInput;
  }

  const shortageWeightKg = dispatchedNetKg.minus(totalReceivedKg);
  const weightedPerKgRate =
    items.length > 0
      ? finalAcceptedKg.gt(0)
        ? grossSettlementNpr.dividedBy(finalAcceptedKg)
        : new Decimal(0)
      : effectiveMillRateUnit === 'QUINTAL'
        ? new Decimal(effectiveMillRate).dividedBy(100)
        : effectiveMillRateUnit === 'MAN'
          ? new Decimal(effectiveMillRate).dividedBy(40)
          : new Decimal(effectiveMillRate);

  // Step A: Process truck-level weight-based deductions
  for (const d of deductions) {
    const val = new Decimal(d.rateOrValue);

    if (d.type === 'WEIGHT_CUT') {
      finalAcceptedKg = finalAcceptedKg.minus(val);
      const monetaryImpact = val.times(weightedPerKgRate);

      calculatedDeductions.push({
        name: d.name,
        type: d.type,
        rateOrValue: d.rateOrValue,
        impactInKg: val.toDecimalPlaces(3).toNumber(),
        impactInNpr: monetaryImpact.toDecimalPlaces(2).toNumber(),
      });
    } else if (d.type === 'SACK_TARE_CUT') {
      const totalTareCutKg = val.times(receivedSacks);
      finalAcceptedKg = finalAcceptedKg.minus(totalTareCutKg);
      const monetaryImpact = totalTareCutKg.times(weightedPerKgRate);

      calculatedDeductions.push({
        name: d.name,
        type: d.type,
        rateOrValue: d.rateOrValue,
        impactInKg: totalTareCutKg.toDecimalPlaces(3).toNumber(),
        impactInNpr: monetaryImpact.toDecimalPlaces(2).toNumber(),
      });
    } else if (d.type === 'PERCENTAGE_CUT') {
      const percentCutKg = finalAcceptedKg.times(val).dividedBy(100);
      finalAcceptedKg = finalAcceptedKg.minus(percentCutKg);
      const monetaryImpact = percentCutKg.times(weightedPerKgRate);

      calculatedDeductions.push({
        name: d.name,
        type: d.type,
        rateOrValue: d.rateOrValue,
        impactInKg: percentCutKg.toDecimalPlaces(3).toNumber(),
        impactInNpr: monetaryImpact.toDecimalPlaces(2).toNumber(),
      });
    }
  }

  if (finalAcceptedKg.isNegative()) {
    throw new BadRequestError('Deductions exceed the total received weight');
  }

  // Step B: Calculate gross settlement after any weight deductions
  if (items.length > 0) {
    // Re-scale proportionally only if truck-level weight deductions reduced finalAcceptedKg
    const totalItemAcceptedKg = calculatedItems.reduce(
      (sum, it) => sum.plus(it.acceptedWeightKg),
      new Decimal(0)
    );
    if (!finalAcceptedKg.equals(totalItemAcceptedKg)) {
      grossSettlementNpr = finalAcceptedKg
        .times(weightedPerKgRate)
        .toDecimalPlaces(2);
    } else {
      grossSettlementNpr = grossSettlementNpr.toDecimalPlaces(2);
    }
  } else {
    grossSettlementNpr = computeMonetaryForKg(
      finalAcceptedKg,
      effectiveMillRate,
      effectiveMillRateUnit
    );
  }

  let totalDeductionsNpr = new Decimal(0);
  let netPayableByMill = new Decimal(grossSettlementNpr);

  // Step C: Process monetary-based deductions
  for (const d of deductions) {
    const val = new Decimal(d.rateOrValue);

    if (d.type === 'PER_UNIT_RATE_CUT') {
      const moneyCut = computeMonetaryForKg(
        finalAcceptedKg,
        val,
        effectiveMillRateUnit
      );

      totalDeductionsNpr = totalDeductionsNpr.plus(moneyCut);
      netPayableByMill = netPayableByMill.minus(moneyCut);

      calculatedDeductions.push({
        name: d.name,
        type: d.type,
        rateOrValue: d.rateOrValue,
        impactInKg: null,
        impactInNpr: moneyCut.toDecimalPlaces(2).toNumber(),
      });
    } else if (d.type === 'FIXED_MONEY_CUT') {
      totalDeductionsNpr = totalDeductionsNpr.plus(val);
      netPayableByMill = netPayableByMill.minus(val);

      calculatedDeductions.push({
        name: d.name,
        type: d.type,
        rateOrValue: d.rateOrValue,
        impactInKg: null,
        impactInNpr: val.toDecimalPlaces(2).toNumber(),
      });
    }
  }

  const ledgerDescriptionSuffix =
    items.length > 1
      ? `${items.length} varieties (${items.map((i) => i.varietyName).join(', ')}) — ${finalAcceptedKg.toFixed(2)} kg accepted`
      : items.length === 1
        ? `${items[0].varietyName}: ${finalAcceptedKg.toFixed(2)} kg accepted @ NPR ${items[0].rate}/${items[0].rateUnit}`
        : `${finalAcceptedKg.toFixed(2)} kg accepted @ NPR ${effectiveMillRate}/${effectiveMillRateUnit}`;

  return {
    receivedWeightKg: totalReceivedKg.toDecimalPlaces(3).toNumber(),
    shortageWeightKg: shortageWeightKg.toDecimalPlaces(3).toNumber(),
    millRate: effectiveMillRate,
    millRateUnit: effectiveMillRateUnit,
    finalAcceptedKg: finalAcceptedKg.toDecimalPlaces(3).toNumber(),
    grossSettlementNpr: grossSettlementNpr.toDecimalPlaces(2).toNumber(),
    totalDeductionsNpr: totalDeductionsNpr.toDecimalPlaces(2).toNumber(),
    netPayableByMill: netPayableByMill.toDecimalPlaces(2).toNumber(),
    calculatedItems,
    calculatedDeductions,
    ledgerDescriptionSuffix,
  };
}

export class SettlementService {
  static async list(params?: { millId?: string; fromDate?: string; toDate?: string }) {
    const where: Prisma.MillSettlementWhereInput = {
      ...(params?.millId ? { millId: params.millId } : {}),
      ...(params?.fromDate || params?.toDate
        ? {
            receiptDate: {
              ...(params?.fromDate ? { gte: new Date(params.fromDate) } : {}),
              ...(params?.toDate ? { lte: new Date(params.toDate) } : {}),
            },
          }
        : {}),
    };

    return prisma.millSettlement.findMany({
      where,
      orderBy: { receiptDate: 'desc' },
      include: {
        dispatch: true,
        mill: { select: { id: true, name: true, code: true } },
        items: true,
        deductions: true,
        createdBy: { select: { id: true, fullName: true, username: true } },
      },
    });
  }

  static async getById(id: string) {
    const settlement = await prisma.millSettlement.findUnique({
      where: { id },
      include: {
        dispatch: {
          include: {
            allocations: {
              include: {
                lot: {
                  include: {
                    purchase: {
                      include: {
                        farmer: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
        mill: true,
        items: true,
        deductions: true,
        createdBy: { select: { id: true, fullName: true, username: true } },
      },
    });

    if (!settlement) {
      throw new NotFoundError('Mill settlement record not found');
    }

    return settlement;
  }

  static async create(input: CreateSettlementInput, userId: string) {
    const dispatch = await prisma.truckDispatch.findUnique({
      where: { id: input.dispatchId },
      include: { mill: true },
    });

    if (!dispatch) {
      throw new NotFoundError('Truck dispatch not found');
    }

    const existing = await prisma.millSettlement.findUnique({
      where: { dispatchId: input.dispatchId },
    });

    if (existing) {
      throw new ConflictError('A settlement has already been recorded for this dispatch');
    }

    const receiptDate = input.receiptDate ? new Date(input.receiptDate) : new Date();
    const dispatchedNetKg = new Decimal(dispatch.netWeightKg.toString());

    const computed = computeSettlementTotals({
      dispatchedNetKg,
      receivedSacks: input.receivedSacks,
      receivedWeightKgInput: input.receivedWeightKg,
      millRateInput: input.millRate,
      millRateUnitInput: input.millRateUnit,
      items: input.items ?? [],
      deductions: input.deductions ?? [],
    });

    return prisma.$transaction(async (tx) => {
      const settlement = await tx.millSettlement.create({
        data: {
          dispatchId: input.dispatchId,
          millId: dispatch.millId,
          receiptDate,
          receivedSacks: input.receivedSacks,
          receivedWeightKg: computed.receivedWeightKg,
          shortageWeightKg: computed.shortageWeightKg,
          millRate: computed.millRate,
          millRateUnit: computed.millRateUnit,
          finalAcceptedKg: computed.finalAcceptedKg,
          grossSettlementNpr: computed.grossSettlementNpr,
          totalDeductionsNpr: computed.totalDeductionsNpr,
          netPayableByMill: computed.netPayableByMill,
          createdById: userId,
          items: {
            create: computed.calculatedItems,
          },
          deductions: {
            create: computed.calculatedDeductions,
          },
        },
        include: {
          items: true,
          deductions: true,
        },
      });

      await tx.truckDispatch.update({
        where: { id: input.dispatchId },
        data: { status: 'RECONCILED' },
      });

      const lastEntry = await tx.ledgerEntry.findFirst({
        where: { partyType: 'RICE_MILL', millId: dispatch.millId },
        orderBy: { transactionDate: 'desc' },
      });

      const prevBalance = lastEntry
        ? new Prisma.Decimal(lastEntry.balanceAfter)
        : new Prisma.Decimal(dispatch.mill.openingBalance);

      const newBalance = prevBalance.plus(computed.netPayableByMill);

      await tx.ledgerEntry.create({
        data: {
          partyType: 'RICE_MILL',
          millId: dispatch.millId,
          transactionDate: receiptDate,
          entryType: 'DEBIT',
          amount: new Prisma.Decimal(computed.netPayableByMill),
          balanceAfter: newBalance,
          referenceType: 'SETTLEMENT',
          referenceId: settlement.id,
          description: `Dispatch ${dispatch.dispatchNumber} settlement (${computed.ledgerDescriptionSuffix})`,
        },
      });

      await LedgerService.recalculateMillLedger(dispatch.millId, tx);

      return settlement;
    });
  }

  static async update(id: string, input: UpdateSettlementInput, _userId: string) {
    const existing = await this.getById(id);
    const dispatch = existing.dispatch;

    const receiptDate = input.receiptDate ? new Date(input.receiptDate) : existing.receiptDate;
    const receivedSacks = input.receivedSacks ?? existing.receivedSacks;
    const receivedWeightKg = input.receivedWeightKg ?? Number(existing.receivedWeightKg);
    const millRate = input.millRate ?? Number(existing.millRate);
    const millRateUnit = input.millRateUnit ?? existing.millRateUnit;

    const itemsToProcess: SettlementVarietyItemInput[] =
      input.items !== undefined
        ? input.items
        : existing.items.map((it) => ({
            varietyName: it.varietyName,
            sacksCount: it.sacksCount,
            receivedWeightKg: Number(it.receivedWeightKg),
            moistureCutType:
              it.moistureCutType === 'PERCENTAGE_CUT' ? 'PERCENTAGE_CUT' : 'WEIGHT_CUT',
            moistureCutValue: Number(it.moistureCutValue),
            rate: Number(it.rate),
            rateUnit: it.rateUnit,
          }));

    const deductionsToProcess: DeductionItemInput[] =
      input.deductions !== undefined
        ? input.deductions
        : existing.deductions.map((d) => ({
            name: d.name,
            type: d.type,
            rateOrValue: Number(d.rateOrValue),
          }));

    const dispatchedNetKg = new Decimal(dispatch.netWeightKg.toString());
    const computed = computeSettlementTotals({
      dispatchedNetKg,
      receivedSacks,
      receivedWeightKgInput: receivedWeightKg,
      millRateInput: millRate,
      millRateUnitInput: millRateUnit,
      items: itemsToProcess,
      deductions: deductionsToProcess,
    });

    return prisma.$transaction(async (tx) => {
      if (input.items !== undefined) {
        await tx.millSettlementItem.deleteMany({ where: { settlementId: id } });
      }
      if (input.deductions !== undefined) {
        await tx.millDeduction.deleteMany({ where: { settlementId: id } });
      }

      const updated = await tx.millSettlement.update({
        where: { id },
        data: {
          receiptDate,
          receivedSacks,
          receivedWeightKg: computed.receivedWeightKg,
          shortageWeightKg: computed.shortageWeightKg,
          millRate: computed.millRate,
          millRateUnit: computed.millRateUnit,
          finalAcceptedKg: computed.finalAcceptedKg,
          grossSettlementNpr: computed.grossSettlementNpr,
          totalDeductionsNpr: computed.totalDeductionsNpr,
          netPayableByMill: computed.netPayableByMill,
          ...(input.items !== undefined
            ? { items: { create: computed.calculatedItems } }
            : {}),
          ...(input.deductions !== undefined
            ? { deductions: { create: computed.calculatedDeductions } }
            : {}),
        },
        include: { items: true, deductions: true },
      });

      const ledgerEntry = await tx.ledgerEntry.findFirst({
        where: { referenceType: 'SETTLEMENT', referenceId: id },
      });

      if (ledgerEntry) {
        await tx.ledgerEntry.update({
          where: { id: ledgerEntry.id },
          data: {
            transactionDate: receiptDate,
            amount: new Prisma.Decimal(computed.netPayableByMill),
            description: `Dispatch ${dispatch.dispatchNumber} settlement (${computed.ledgerDescriptionSuffix}) [Updated]`,
          },
        });
      }

      await LedgerService.recalculateMillLedger(existing.millId, tx);

      return updated;
    });
  }

  static async delete(id: string) {
    const existing = await this.getById(id);

    return prisma.$transaction(async (tx) => {
      await tx.truckDispatch.update({
        where: { id: existing.dispatchId },
        data: { status: 'IN_TRANSIT' },
      });

      await tx.millSettlementItem.deleteMany({ where: { settlementId: id } });
      await tx.millDeduction.deleteMany({ where: { settlementId: id } });

      await tx.ledgerEntry.deleteMany({
        where: { referenceType: 'SETTLEMENT', referenceId: id },
      });

      const deleted = await tx.millSettlement.delete({ where: { id } });

      await LedgerService.recalculateMillLedger(existing.millId, tx);

      return deleted;
    });
  }
}
