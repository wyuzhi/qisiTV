import { http } from "./request";

type ArchivedMessage = {
    id: string;
    role: "user" | "assistant";
    content?: string;
    reasoning?: string;
    resultUrls?: string[];
    attachments?: { name?: string; storageKey?: string; url?: string }[];
};

export type ArchivedCreationConversation = {
    id: string;
    updatedAt: string;
    deleted?: boolean;
    document?: { title?: string; canvasId?: string; messages: ArchivedMessage[] };
};

export async function listArchivedCreationConversations(signal: AbortSignal) {
    const { conversations, deletedIds } = await http.get<{
        conversations: ArchivedCreationConversation[];
        deletedIds: string[];
    }>("/creation-conversations", { signal });
    const deleted = new Set(deletedIds);
    return conversations.filter(record => record.document && !record.deleted && !deleted.has(record.id));
}
