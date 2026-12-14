import { assistantMutationConfig, assistantReadConfig } from "./agent-assistant-session";
import { http } from "./request";

export type AssistantPromptTemplate = {
    name: string;
    description: string;
    content: string;
    truncated?: boolean;
    updatedAt?: string;
};

export type AssistantPersonalizationSnapshot = {
    directory: string;
    agentsFile: string;
    promptsDir: string;
    instructions: string;
    instructionsTruncated?: boolean;
    instructionsError?: string;
    instructionsMaxBytes: number;
    prompts: AssistantPromptTemplate[];
    maxPrompts: number;
    promptMaxBytes: number;
};

export async function getAssistantPersonalization(): Promise<AssistantPersonalizationSnapshot> {
    const data = await http.get<AssistantPersonalizationSnapshot>(
        "/assistant/personalization",
        await assistantReadConfig(),
    );
    return {
        directory: data?.directory || "",
        agentsFile: data?.agentsFile || "",
        promptsDir: data?.promptsDir || "",
        instructions: data?.instructions || "",
        ...(data?.instructionsTruncated ? { instructionsTruncated: true } : {}),
        ...(data?.instructionsError ? { instructionsError: data.instructionsError } : {}),
        instructionsMaxBytes: data?.instructionsMaxBytes || 16 * 1024,
        prompts: Array.isArray(data?.prompts) ? data.prompts : [],
        maxPrompts: data?.maxPrompts || 64,
        promptMaxBytes: data?.promptMaxBytes || 32 * 1024,
    };
}

export async function saveAssistantInstructions(instructions: string): Promise<AssistantPersonalizationSnapshot> {
    return http.put<AssistantPersonalizationSnapshot>(
        "/assistant/personalization/instructions",
        { instructions },
        await assistantMutationConfig(),
    );
}

export async function saveAssistantPromptTemplate(
    name: string,
    payload: { description: string; content: string; overwrite?: boolean },
): Promise<AssistantPersonalizationSnapshot> {
    return http.put<AssistantPersonalizationSnapshot>(
        `/assistant/personalization/prompts/${encodeURIComponent(name)}`,
        payload,
        await assistantMutationConfig(),
    );
}

export async function deleteAssistantPromptTemplate(name: string): Promise<AssistantPersonalizationSnapshot> {
    return http.delete<AssistantPersonalizationSnapshot>(
        `/assistant/personalization/prompts/${encodeURIComponent(name)}`,
        await assistantMutationConfig(),
    );
}
