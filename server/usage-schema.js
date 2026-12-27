import { z } from "zod";

const percentage = z.number().min(0).max(100);
const timestamp = z.number().min(0).max(8.64e15).nullable();
const limit = z.object({
  label: z.enum(["5시간", "주간", "월간"]),
  usedPct: percentage, remainingPct: percentage, resetsAt: timestamp.optional(),
});

export const usageSnapshot = z.object({
  checkedAt: timestamp,
  refreshing: z.boolean().optional(),
  providers: z.array(z.object({
    id: z.enum(["agy", "codex", "claude", "omp"]),
    status: z.enum(["ok", "login", "error", "pending"]),
    stale: z.boolean().optional(),
    note: z.string().max(160).refine(value => !value.includes("@")).nullish(),
    checkedAt: timestamp,
    highestUsedPct: percentage.nullish(),
    limits: z.array(limit).max(3),
    subLimits: z.array(limit).max(2).optional(),
  })).max(4),
});
