import { conversationStoreContract } from "../contract.js";
import { InMemoryConversationStore } from "../store.js";

// Top-level await: the suite registers during collection.
await conversationStoreContract(() => new InMemoryConversationStore(), {
  label: "InMemoryConversationStore",
});
