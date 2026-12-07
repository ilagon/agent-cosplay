# Cosplay

A local-first, harness-agnostic environment manager that lets one developer run AI coding agents with different instructions and skills per task, without installing skills globally or into project repositories.

## Language

### Profiles and skills

**Profile**:
A named definition of how an agent works: its instructions and its selected skills.
_Avoid_: Cosplay (as a noun for a profile), persona, environment

**Skill**:
A complete skill directory (a `SKILL.md` plus its references, scripts and assets) identified by a qualified skill ID.
_Avoid_: Plugin, capability

**Skill Package**:
The group of skills that share one source, such as one Git repository (`mattpocock/skills`). Membership comes from where a skill was installed from, never from user curation.
_Avoid_: Skill pack, bundle, collection

**Global Skill**:
A skill that Cosplay adds to every profile.
_Avoid_: Native global skill (a skill folder the harness discovers on its own; Cosplay calls this an **Unmanaged Skill**)

**Unmanaged Skill**:
A skill the harness discovers from outside Cosplay, such as a folder in `~/.agents/skills`. In strict mode it counts as a leak.
_Avoid_: Global skill, ambient skill

**Skill Pack**:
A user-curated, named bundle of skills from any packages. Not part of v0.1.
_Avoid_: Skill package
