import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { AssistantSkillSelection } from "@/services/api/agent-assistant";
import type { Skill } from "@/services/api/skills";
import type { AssistantInputDraft } from "@/services/assistant-attachments";
import { appendAssistantDraft } from "./canvas-assistant-copy";
import type { AssistantPageStarter } from "./canvas-assistant-page-launchpad";

type Template = NonNullable<AssistantInputDraft["template"]>;
type SkillDraft = Pick<AssistantInputDraft, "skills" | "requestedSkillId" | "automaticSkillId">;

function skillSelection(skill: Skill): AssistantSkillSelection {
    const { skillId, versionId, contentHash, skillName, version } = skill;
    return { skillId, versionId, contentHash, skillName, version };
}

function templateBase(draft: string, template?: Template) {
    if (draft === template?.prompt) return "";
    const suffix = template?.prompt ? `\n\n${template.prompt}` : "";
    return suffix && draft.endsWith(suffix) ? draft.slice(0, -suffix.length) : undefined;
}

export function useAssistantDraftTemplates({
    draft, setDraft, identity, ready, starters, initialPrompt, initialSkillId, availableSkills, onApply,
}: {
    draft: string;
    setDraft: Dispatch<SetStateAction<string>>;
    identity: string;
    ready: boolean;
    starters?: readonly AssistantPageStarter[];
    initialPrompt?: string;
    initialSkillId?: string;
    availableSkills: readonly Skill[];
    onApply: () => void;
}) {
    const [skillDraft, setSkillDraft] = useState<SkillDraft>({ skills: [] });
    const [template, setTemplate] = useState<Template>();
    const [pendingTemplate, setPendingTemplate] = useState<Template>();
    const appliedQuery = useRef("");

    const restore = useCallback((saved?: AssistantInputDraft | null) => {
        setSkillDraft({
            skills: saved?.skills ?? [],
            automaticSkillId: saved?.automaticSkillId,
            requestedSkillId: saved?.requestedSkillId,
        });
        setTemplate(saved?.template);
        setPendingTemplate(undefined);
    }, []);

    const applyTemplate = useCallback((choice: Template, mode: "append" | "replace") => {
        const { prompt, skillId } = choice;
        setDraft(current => mode === "replace" ? prompt : appendAssistantDraft(templateBase(current, template) ?? current, prompt));
        setSkillDraft(current => ({
            skills: current.skills.filter(item => item.skillId !== current.automaticSkillId || item.skillId === skillId),
            automaticSkillId: current.automaticSkillId === skillId ? skillId : undefined,
            requestedSkillId: skillId,
        }));
        setTemplate(choice);
        setPendingTemplate(undefined);
        onApply();
    }, [onApply, setDraft, template]);

    const chooseTemplate = useCallback((choice: Template) => {
        if (!draft.trim() || draft === choice.prompt || templateBase(draft, template) !== undefined) {
            applyTemplate(choice, "append");
        } else {
            setPendingTemplate(choice);
        }
    }, [applyTemplate, draft, template]);

    useEffect(() => {
        if (!ready) return;
        const prompt = initialPrompt?.trim() ?? "";
        const skillId = initialSkillId?.trim() ?? "";
        if (!prompt && !skillId) {
            appliedQuery.current = "";
            return;
        }
        const key = `${identity}\0${prompt}\0${skillId}`;
        if (key === appliedQuery.current) return;
        appliedQuery.current = key;
        const starter = starters?.find(item => item.skillId === skillId);
        const text = prompt || starter?.prompt;
        if (text) {
            chooseTemplate({ prompt: text, starterId: starter?.id, skillId: skillId || undefined });
        } else if (skillId) {
            setSkillDraft(current => ({ ...current, requestedSkillId: skillId }));
        }
    }, [chooseTemplate, identity, initialPrompt, initialSkillId, ready, starters]);

    const { requestedSkillId } = skillDraft;
    useEffect(() => {
        if (!ready || !requestedSkillId) return;
        const skill = availableSkills.find(item => item.skillId === requestedSkillId && item.versionId && item.contentHash);
        if (!skill) return;
        setSkillDraft(current => {
            if (current.requestedSkillId !== requestedSkillId) return current;
            if (current.skills.some(item => item.skillId === requestedSkillId)) {
                return { ...current, requestedSkillId: undefined };
            }
            return {
                skills: [...current.skills, skillSelection(skill)],
                automaticSkillId: template?.skillId === requestedSkillId ? requestedSkillId : current.automaticSkillId,
            };
        });
    }, [availableSkills, ready, requestedSkillId, template?.skillId]);

    const addSkill = (skill: Skill) => setSkillDraft(current => ({
        skills: [...current.skills.filter(item => item.skillId !== skill.skillId), skillSelection(skill)],
        automaticSkillId: current.automaticSkillId === skill.skillId ? undefined : current.automaticSkillId,
        requestedSkillId: current.requestedSkillId === skill.skillId ? undefined : current.requestedSkillId,
    }));

    const removeSkill = (skillId: string) => {
        setSkillDraft(current => ({
            skills: current.skills.filter(item => item.skillId !== skillId),
            automaticSkillId: current.automaticSkillId === skillId ? undefined : current.automaticSkillId,
            requestedSkillId: current.requestedSkillId === skillId ? undefined : current.requestedSkillId,
        }));
        if (template?.skillId === skillId) {
            setTemplate({ prompt: template.prompt });
        }
    };

    return {
        ...skillDraft,
        template,
        restore,
        chooseTemplate,
        pendingTemplate,
        confirmTemplate: (mode: "append" | "replace") => {
            if (pendingTemplate) applyTemplate(pendingTemplate, mode);
        },
        cancelTemplate: () => setPendingTemplate(undefined),
        addSkill,
        removeSkill,
        toggleSkill: (skill: Skill) => {
            if (skillDraft.skills.some(item => item.skillId === skill.skillId)) removeSkill(skill.skillId);
            else addSkill(skill);
        },
    };
}
