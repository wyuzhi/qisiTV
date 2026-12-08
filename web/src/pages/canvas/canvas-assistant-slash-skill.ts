import type { Skill } from "@/services/api/skills";

export type AssistantSlashSkillTrigger = {
    start: number;
    end: number;
    query: string;
};

/**
 * Detect a `/` skill command trigger right before the caret.
 * Fires only at the beginning of input or after whitespace so URLs (`https://...`)
 * and path tokens (`a/b`) never pop up the skill picker.
 */
export function findAssistantSlashSkillTrigger(
    value: string,
    cursor: number,
): AssistantSlashSkillTrigger | null {
    if (cursor <= 0 || cursor > value.length) return null;
    const before = value.slice(0, cursor);
    const match = /(?:^|\s)(\/[^\s/]*)$/.exec(before);
    if (!match) return null;
    const token = match[1];
    const start = cursor - token.length;
    return {
        start,
        end: cursor,
        query: token.slice(1),
    };
}

export function filterAssistantSlashSkills(skills: Skill[], query: string): Skill[] {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return skills;
    return skills.filter((skill) => {
        const fields = [skill.skillName, skill.skillId, skill.description];
        return fields.some((field) => typeof field === "string" && field.toLowerCase().includes(normalized));
    });
}

export function stripAssistantSlashTrigger(
    value: string,
    trigger: Pick<AssistantSlashSkillTrigger, "start" | "end">,
): { nextValue: string; cursor: number } {
    const before = value.slice(0, trigger.start);
    const after = value.slice(trigger.end);
    if (before.endsWith(" ") && after.startsWith(" ")) {
        return { nextValue: `${before}${after.slice(1)}`, cursor: before.length };
    }
    if (!before && after.startsWith(" ")) {
        return { nextValue: after.slice(1), cursor: 0 };
    }
    return { nextValue: `${before}${after}`, cursor: before.length };
}
