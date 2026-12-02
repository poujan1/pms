import { z } from 'zod';
import { RateUnit, HarvesterChargeHandling } from '@prisma/client';

export const createPurchaseSchema = z.object({
  purchaseNumber: z.string().min(1),
  farmerId: z.string().uuid(),
  purchaseDate: z.string().optional().nullable(),
  variety: z.string().optional(),
  fieldLocation: z.string().optional(),
  sackCount: z.number().int().positive('Sack count must be at least 1'),
  grossWeightKg: z.number().min(0, 'Gross weight cannot be negative').optional().default(0),
  sackTareWeightKg: z.number().min(0, 'Tare weight cannot be negative').optional().default(0),
  rate: z.number().positive('Rate must be positive'),
  rateUnit: z.nativeEnum(RateUnit).default(RateUnit.KG),
  notes: z.string().optional(),
  harvester: z
    .object({
      machineId: z.string().uuid(),
      landArea: z.string().optional().nullable(),
      durationMinutes: z.number().int().positive('Duration must be greater than 0 minutes'),
      hourlyRate: z.number().positive('Hourly rate must be greater than 0'),
      chargeHandling: z.nativeEnum(HarvesterChargeHandling).default(HarvesterChargeHandling.FARMER_DEDUCTION),
      notes: z.string().optional().nullable(),
    })
    .optional()
    .nullable(),
});

export const updatePurchaseSchema = z.object({
  purchaseNumber: z.string().min(1).optional(),
  farmerId: z.string().uuid().optional(),
  purchaseDate: z.string().optional().nullable(),
  variety: z.string().optional(),
  fieldLocation: z.string().optional(),
  sackCount: z.number().int().positive('Sack count must be at least 1').optional(),
  grossWeightKg: z.number().min(0, 'Gross weight cannot be negative').optional(),
  sackTareWeightKg: z.number().min(0, 'Tare weight cannot be negative').optional(),
  rate: z.number().positive('Rate must be positive').optional(),
  rateUnit: z.nativeEnum(RateUnit).optional(),
  notes: z.string().optional(),
});

export type CreatePurchaseInput = z.infer<typeof createPurchaseSchema>;
export type UpdatePurchaseInput = z.infer<typeof updatePurchaseSchema>;
