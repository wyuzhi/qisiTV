import localforage from "localforage";

// These use existing website database names so handles and receipts survive
// upgrades. Importing a shared canvas component must not open either database.
let handles: LocalForage | undefined;
let tasks: LocalForage | undefined;

export function folderHandleStore() {
    return handles ??= localforage.createInstance({
        name: "qisitv-folder-handles", storeName: "handles", driver: localforage.INDEXEDDB,
    });
}

export function browserTaskStore() {
    return tasks ??= localforage.createInstance({ name: "qisitv-browser", storeName: "likeai_tasks" });
}
