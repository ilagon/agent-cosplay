import type { PromptAdapter, PromptOption } from "../cli/prompts.ts";
import { getSkillPackageId, getSkillVisibleName, type SkillsLock } from "./lockfile.ts";

export interface SkillPackageMember {
  readonly id: string;
  readonly name: string;
}

export interface SkillPackageGroup {
  readonly packageId: string;
  readonly skills: readonly SkillPackageMember[];
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function groupSkillsByPackage(lock: SkillsLock): SkillPackageGroup[] {
  const byPackage = new Map<string, SkillPackageMember[]>();
  const sortedIds = Object.keys(lock.skills).sort(compareStrings);

  for (const id of sortedIds) {
    const pkgId = getSkillPackageId(id);
    const member: SkillPackageMember = {
      id,
      name: getSkillVisibleName(id),
    };
    const list = byPackage.get(pkgId);
    if (list) {
      list.push(member);
    } else {
      byPackage.set(pkgId, [member]);
    }
  }

  return Array.from(byPackage.keys())
    .sort(compareStrings)
    .map((packageId) => ({
      packageId,
      skills: byPackage.get(packageId) ?? [],
    }));
}

export async function pickSkillsForProfile(input: {
  readonly profileName: string;
  readonly packages: readonly SkillPackageGroup[];
  readonly prompts: PromptAdapter;
}): Promise<string[] | null> {
  const { profileName, packages, prompts } = input;
  if (packages.length === 0) {
    return [];
  }

  const selected = new Set<string>();
  const packageById = new Map(packages.map((pkg) => [pkg.packageId, pkg]));

  prompts.intro(`Select skill packages for profile "${profileName}"`);

  while (true) {
    const packageOptions: PromptOption<string>[] = packages.map((pkg) => {
      const selectedCount = pkg.skills.filter((s) => selected.has(s.id)).length;
      const badge =
        selectedCount === 0 ? "[ ]" : selectedCount === pkg.skills.length ? "[●]" : "[◐]";
      return {
        value: pkg.packageId,
        label: `${badge} ${pkg.packageId}`,
        hint: `${selectedCount}/${pkg.skills.length} skill(s)`,
      };
    });

    packageOptions.push({
      value: "__done__",
      label: "Done — create profile",
      hint: `${selected.size} skill(s) selected`,
    });

    const choice = await prompts.select({
      message: `Select skills for profile "${profileName}" (${selected.size} selected)`,
      options: packageOptions,
    });

    if (prompts.isCancel(choice)) {
      prompts.cancel("Profile creation cancelled.");
      return null;
    }

    if (choice === "__done__") {
      return Array.from(selected).sort(compareStrings);
    }

    const pkg = packageById.get(choice);
    if (!pkg) {
      continue;
    }

    const selectedInPkg = pkg.skills.filter((s) => selected.has(s.id)).map((s) => s.id);
    const actionOptions: PromptOption<"select_all" | "pick_individual" | "clear_all" | "back">[] = [];
    if (selectedInPkg.length < pkg.skills.length) {
      actionOptions.push({
        value: "select_all",
        label: `Enable entire package (${pkg.skills.length} skill(s))`,
        hint: pkg.skills.map((s) => s.name).join(", "),
      });
    }
    actionOptions.push({
      value: "pick_individual",
      label: "Open package and pick individual skills…",
      hint: `${selectedInPkg.length}/${pkg.skills.length} currently ticked`,
    });
    if (selectedInPkg.length > 0) {
      actionOptions.push({
        value: "clear_all",
        label: `Clear package selection (${selectedInPkg.length} selected)`,
      });
    }
    actionOptions.push({
      value: "back",
      label: "Back to packages",
    });

    const action = await prompts.select({
      message: `Package "${pkg.packageId}" (${selectedInPkg.length}/${pkg.skills.length} selected)`,
      options: actionOptions,
    });

    if (prompts.isCancel(action)) {
      prompts.cancel("Profile creation cancelled.");
      return null;
    }

    if (action === "select_all") {
      for (const skill of pkg.skills) {
        selected.add(skill.id);
      }
      continue;
    }

    if (action === "clear_all") {
      for (const skill of pkg.skills) {
        selected.delete(skill.id);
      }
      continue;
    }

    if (action === "pick_individual") {
      const picked = await prompts.multiselect({
        message: `Pick skills from "${pkg.packageId}"`,
        options: pkg.skills.map((skill) => ({
          value: skill.id,
          label: skill.name,
          hint: skill.id,
        })),
        initialValues: selectedInPkg,
        required: false,
      });

      if (prompts.isCancel(picked)) {
        prompts.cancel("Profile creation cancelled.");
        return null;
      }

      for (const skill of pkg.skills) {
        selected.delete(skill.id);
      }
      for (const id of picked) {
        selected.add(id);
      }
    }
  }
}
