import { z } from "zod";

export const PROFILE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const SKILL_SEGMENT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export const ProfileNameSchema = z
  .string()
  .min(1, "must not be empty")
  .refine(
    (value) => PROFILE_NAME_PATTERN.test(value) && !value.includes(".."),
    "must be a valid profile name without path traversal or path separators",
  );

export const SkillRefSchema = z
  .string()
  .min(1, "must not be empty")
  .refine((value) => {
    if (value.includes("\\") || value.startsWith("/") || value.endsWith("/")) {
      return false;
    }
    const segments = value.split("/");
    return segments.every(
      (segment) => SKILL_SEGMENT_PATTERN.test(segment) && !segment.includes(".."),
    );
  }, "must be a valid skill identifier without path traversal");

export const CosplayConfigSchema = z.strictObject({
  schema_version: z.literal(1),
  default_profile: ProfileNameSchema.optional(),
  default_harness: z.string().min(1).optional(),
  skills: z.array(SkillRefSchema).default([]),
});

export type CosplayConfig = z.infer<typeof CosplayConfigSchema>;

export const PortableProfilePathSchema = z
  .string()
  .min(1, "must not be empty")
  .refine(
    (value) => !value.includes("\\"),
    'must use forward slashes ("/") instead of backslashes ("\\") for cross-platform portability',
  );

export const HarnessFragmentSchema = z.strictObject({
  config: PortableProfilePathSchema.optional(),
});

export const ProfileConfigSchema = z.strictObject({
  schema_version: z.literal(1),
  name: ProfileNameSchema,
  description: z.string().optional(),
  default_harness: z.string().min(1).optional(),
  instructions: PortableProfilePathSchema.optional(),
  skills: z.array(SkillRefSchema).default([]),
  harnesses: z.record(z.string().min(1), HarnessFragmentSchema).optional(),
});

export type ProfileConfig = z.infer<typeof ProfileConfigSchema>;
