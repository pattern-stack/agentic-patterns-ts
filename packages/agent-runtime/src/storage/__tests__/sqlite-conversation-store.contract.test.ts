import Database from "better-sqlite3";
import { afterEach } from "vitest";
import { conversationStoreContract } from "../../conversation/contract.js";
import { SQLiteConversationStore } from "../conversation-store.js";

const open: SQLiteConversationStore[] = [];
afterEach(() => {
  for (const store of open.splice(0)) store.close();
});

// Top-level await: the suite registers during collection.
await conversationStoreContract(
  () => {
    const store = new SQLiteConversationStore({ path: ":memory:", Database });
    open.push(store);
    return store;
  },
  { label: "SQLiteConversationStore" },
);
