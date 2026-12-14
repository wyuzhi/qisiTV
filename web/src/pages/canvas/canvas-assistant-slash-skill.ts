import type { AssistantPromptTemplate } from "@/services/api/assistant-personalization";
import type { Skill } from "@/services/api/skills";

export type AssistantSlashSkillTrigger = {
    start: number;
    end: number;
    query: string;
};

/**
 * Detect a `/` skill or prompt-template command trigger right before the caret.
 * Fires only at the beginning of input or after whitespace so URLs (`https://...`)
 * and path tokens (`a/b`) never pop up the menu.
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

export function isLeadingAssistantSlashTrigger(
    value: string,
    trigger: Pick<AssistantSlashSkillTrigger, "start">,
): boolean {
    return value.slice(0, trigger.start).trim().length === 0;
}

export function filterAssistantSlashSkills(skills: Skill[], query: string): Skill[] {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return skills;
    return skills.filter((skill) => {
        const fields = [skill.skillName, skill.skillId, skill.description];
        return fields.some((field) => typeof field === "string" && field.toLowerCase().includes(normalized));
    });
}

export function filterAssistantSlashPrompts(prompts: AssistantPromptTemplate[], query: string): AssistantPromptTemplate[] {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return prompts;
    return prompts.filter((item) => {
        const fields = [item.name, item.description];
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

export function replaceAssistantSlashTriggerWithPrompt(
    value: string,
    trigger: Pick<AssistantSlashSkillTrigger, "start" | "end">,
    promptName: string,
): { nextValue: string; cursor: number } {
    // Extend end across any trailing non-whitespace characters of the same slash token
    // so picking a prompt while the caret is mid-token (`/sto|ryboard`) cleanly replaces the whole token.
    let tokenEnd = trigger.end;
    while (tokenEnd < value.length && !/\s/.test(value[tokenEnd]!)) {
        tokenEnd += 1;
    }
    const before = value.slice(0, trigger.start);
    const after = value.slice(tokenEnd);
    const prefix = `/${promptName}`;
    const insertion = after.startsWith(" ") ? prefix : `${prefix} `;
    const nextValue = `${before}${insertion}${after}`;
    return {
        nextValue,
        cursor: before.length + prefix.length + 1,
    };
}
