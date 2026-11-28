import type { Message } from "@langchain/langgraph-sdk";

import {
  extractContentFromMessage,
  extractTextFromMessage,
  hasToolCalls,
  parseUploadedFiles,
} from "./utils";

export const UNGROUNDED_MARKER = "<!-- HISTORY_RAG_UNGROUNDED -->";

export function getExportableAnswer(message: Message) {
  if (message.type !== "ai" || hasToolCalls(message)) return "";
  return extractContentFromMessage(message)
    .replaceAll(UNGROUNDED_MARKER, "")
    .trim();
}

export function findSavedAnswer(
  messages: Message[],
  messageId: string,
  status?: string,
) {
  const index = messages.findIndex((message) => message.id === messageId);
  const message = messages[index];
  const markdown = message ? getExportableAnswer(message) : "";
  if (!markdown) return null;

  const isQuestion = (item: Message) =>
    item.type === "human" &&
    !extractTextFromMessage(item).includes("<task_memory_matches>");
  if (status === "busy" && !messages.slice(index + 1).some(isQuestion))
    return null;

  const priorQuestion = messages.slice(0, index).reverse().find(isQuestion);
  const question = priorQuestion
    ? parseUploadedFiles(
        extractTextFromMessage(priorQuestion),
      ).cleanContent.trim()
    : "";
  return { markdown, question };
}
