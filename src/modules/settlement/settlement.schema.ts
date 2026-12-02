import { z } from 'zod';
import { DeductionType, RateUnit } from '@prisma/client';

export const deductionItemSchema = z.object({
  name: z.string().min(1),
  type: z.nativeEnum(DeductionType),
  rateOrValue: z.number().min(0),
});

export const settlementVarietyItemSchema = z.object({
  varietyName: z.string().trim().min(1, 'Variety name is required'),
  sacksCount: z.number().int().min(0).optional().nullable(),
  receivedWeightKg: z.number().positive('Weight must be positive'),
  moistureCutType: z.enum(['WEIGHT_CUT', 'PERCENTAGE_CUT']).default('WEIGHT_CUT'),
  moistureCutValue: z.number().min(0).default(0),
  rate: z.number().positive('Rate must be positive'),
  rateUnit: z.nativeEnum(RateUnit).default(RateUnit.KG),
});

export const createSettlementSchema = z
  .object({
    dispatchId: z.string().uuid(),
    receiptDate: z.string().optional().nullable(),
    receivedSacks: z.number().int().positive(),
    receivedWeightKg: z.number().positive().optional(),
    millRate: z.number().positive().optional(),
    millRateUnit: z.nativeEnum(RateUnit).default(RateUnit.KG),
    items: z.array(settlementVarietyItemSchema).default([]),
    deductions: z.array(deductionItemSchema).default([]),
  })
  .refine(
    (data) =>
      data.items.length > 0 ||
      (data.receivedWeightKg !== undefined && data.millRate !== undefined),
    {
      message:
        'Provide either variety breakdown items or receivedWeightKg and millRate',
    }
  );

export const updateSettlementSchema = z.object({
  receiptDate: z.string().optional().nullable(),
  receivedSacks: z.number().int().positive().optional(),
  receivedWeightKg: z.number().positive().optional(),
  millRate: z.number().positive().optional(),
  millRateUnit: z.nativeEnum(RateUnit).optional(),
  items: z.array(settlementVarietyItemSchema).optional(),
  deductions: z.array(deductionItemSchema).optional(),
});

export type DeductionItemInput = z.infer<typeof deductionItemSchema>;
export type SettlementVarietyItemInput = z.infer<typeof settlementVarietyItemSchema>;
export type CreateSettlementInput = z.infer<typeof createSettlementSchema>;
export type UpdateSettlementInput = z.infer<typeof updateSettlementSchema>;
