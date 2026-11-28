import assert from "node:assert/strict";
import test from "node:test";

import type { Message } from "@langchain/langgraph-sdk";

import {
  findSavedAnswer,
  getExportableAnswer,
  UNGROUNDED_MARKER,
} from "./answer-export.js";

const question: Message = {
  id: "q1",
  type: "human",
  content: "民国财政的主要变化",
};
const answer: Message = {
  id: "a1",
  type: "ai",
  content: `| 年份 | 页码 |\n| --- | ---: |\n| 1912 | 1 [citation:1] |\n\n${UNGROUNDED_MARKER}`,
};

void test("exports only the saved answer selected by the message ID", () => {
  const newerAnswer: Message = { id: "a2", type: "ai", content: "后续问答" };
  const messages = [question, answer, newerAnswer];
  assert.deepEqual(findSavedAnswer(messages, "a1", "idle"), {
    markdown: "| 年份 | 页码 |\n| --- | ---: |\n| 1912 | 1 [citation:1] |",
    question: question.content,
  });
  assert.equal(findSavedAnswer(messages, "missing", "idle"), null);
  assert.equal(findSavedAnswer(messages, "q1", "idle"), null);
});

void test("keeps saved historical answers exportable during the next turn", () => {
  const newerQuestion: Message = {
    id: "q2",
    type: "human",
    content: "再看一条",
  };
  const partial: Message = { id: "a2", type: "ai", content: "后续回答开头" };
  const messages = [question, answer, newerQuestion, partial];
  assert.equal(findSavedAnswer(messages, "a2", "busy"), null);
  assert.equal(
    findSavedAnswer(messages, "a1", "busy")?.question,
    question.content,
  );
});

void test("ignores injected task memory when naming the file and rejects tool calls", () => {
  const hidden: Message = {
    id: "hidden",
    type: "human",
    content: "<task_memory_matches>旧任务</task_memory_matches>",
  };
  const toolCall: Message = {
    id: "pre",
    type: "ai",
    content: "我来查资料",
    tool_calls: [{ id: "call", name: "book_search", args: {} }],
  };
  assert.equal(
    findSavedAnswer([question, hidden, toolCall, answer], "a1")?.question,
    question.content,
  );
  assert.equal(getExportableAnswer(toolCall), "");
});
