import { z } from 'zod';
import { BuyerCategory } from '@prisma/client';

export const createMillSchema = z.object({
  code: z.string().trim().min(1, 'Buyer/Mill code is required').max(50),
  name: z.string().trim().min(2, 'Name is required').max(100),
  buyerType: z.nativeEnum(BuyerCategory).default(BuyerCategory.RICE_MILL),
  contactPerson: z.string().trim().optional().nullable(),
  phone: z.string().trim().max(20).optional().nullable(),
  location: z.string().trim().max(100).optional().nullable(),
  openingBalance: z.coerce.number().default(0), // +ve: Buyer/Mill owes us, -ve: Advance
});

export const updateMillSchema = createMillSchema.partial();

export const createContractSchema = z.object({
  contractNumber: z.string().trim().min(1),
  variety: z.string().trim().min(1),
  targetWeightKg: z.coerce.number().positive(),
  ratePerKg: z.coerce.number().positive(),
  maxMoisture: z.coerce.number().optional().nullable(),
});

export type CreateMillInput = z.infer<typeof createMillSchema>;
export type UpdateMillInput = z.infer<typeof updateMillSchema>;
export type CreateContractInput = z.infer<typeof createContractSchema>;
