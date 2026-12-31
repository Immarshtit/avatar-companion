import { z } from "zod";

const percentage = z.number().min(0).max(100);
const timestamp = z.number().min(0).max(8.64e15).nullable();
const limit = z.object({
  label: z.enum(["5시간", "주간", "월간"]),
  usedPct: percentage, remainingPct: percentage, resetsAt: timestamp.optional(),
});

export const usageKind = z.enum(["agy", "codex", "claude", "omp"]);
export const usageProfile = z.string().regex(/^(?:\.(?:codex|claude|omp|agy)(?:-[a-z0-9_-]{1,32})?)?$/i);
export const usageSource = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-_]{0,31}$/i),
  kind: usageKind,
  label: z.string().trim().min(1).max(12),
  title: z.string().trim().min(1).max(32),
  profile: usageProfile.optional().default(""),
  enabled: z.boolean().optional().default(true),
});
export const detectedUsageProfile = z.object({
  kind: usageKind,
  profile: usageProfile,
  title: z.string().max(32),
  label: z.string().max(12),
});

export const usageSnapshot = z.object({
  checkedAt: timestamp,
  refreshing: z.boolean().optional(),
  sources: z.array(usageSource).max(12).optional(),
  detectedProfiles: z.array(detectedUsageProfile).max(12).optional(),
  providers: z.array(z.object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-_]{0,31}$/i),
    kind: usageKind.optional(),
    label: z.string().trim().min(1).max(12).optional(),
    title: z.string().trim().min(1).max(32).optional(),
    profile: usageProfile.optional(),
    status: z.enum(["ok", "login", "error", "pending"]),
    stale: z.boolean().optional(),
    note: z.string().max(160).refine(value => !value.includes("@")).nullish(),
    checkedAt: timestamp,
    highestUsedPct: percentage.nullish(),
    limits: z.array(limit).max(3),
    subLimits: z.array(limit).max(2).optional(),
  })).max(12),
});
