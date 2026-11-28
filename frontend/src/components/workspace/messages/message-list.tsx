import type { Message } from "@langchain/langgraph-sdk";
import type { UseStream } from "@langchain/langgraph-sdk/react";
import { ClockIcon } from "lucide-react";

import {
  Conversation,
  ConversationContent,
} from "@/components/ai-elements/conversation";
import { useI18n } from "@/core/i18n/hooks";
import {
  extractContentFromMessage,
  extractPresentFilesFromMessage,
  extractTextFromMessage,
  parseUploadedFiles,
  groupMessages,
  hasContent,
  hasPresentFiles,
  hasReasoning,
} from "@/core/messages/utils";
import { useRehypeSplitWordsIntoSpans } from "@/core/rehype";
import type { Subtask } from "@/core/tasks";
import { useUpdateSubtask } from "@/core/tasks/context";
import type { AgentThreadState } from "@/core/threads";
import type { KnowledgeCitationRegistryItem } from "@/core/threads";
import { env } from "@/env";
import { cn } from "@/lib/utils";

import { ArtifactFileList } from "../artifacts/artifact-file-list";

import { MarkdownContent } from "./markdown-content";
import { MessageGroup } from "./message-group";
import { MessageListItem } from "./message-list-item";
import { MessageListSkeleton } from "./skeleton";
import { SubtaskCard } from "./subtask-card";
import { SuggestedQuestions } from "./suggested-questions";

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

export function MessageList({
  className,
  threadId,
  thread,
  messagesOverride,
  isSubmitting = false,
  citationRegistryOverride,
  paddingBottom = 160,
  runElapsedSeconds,
}: {
  className?: string;
  threadId: string;
  thread: UseStream<AgentThreadState>;
  /** When set (e.g. from onFinish), use instead of thread.messages so SSE end shows complete state. */
  messagesOverride?: Message[];
  isSubmitting?: boolean;
  /** Keep messages and citation registry from the same completed state snapshot. */
  citationRegistryOverride?: KnowledgeCitationRegistryItem[];
  paddingBottom?: number;
  runElapsedSeconds?: number;
}) {
  const { t } = useI18n();
  const rehypePlugins = useRehypeSplitWordsIntoSpans(thread.isLoading);
  const updateSubtask = useUpdateSubtask();
  const messages = messagesOverride ?? thread.messages;
  const latestQuestion = [...messages]
    .reverse()
    .find(
      (message) =>
        message.type === "human" &&
        !extractTextFromMessage(message).includes("<task_memory_matches>"),
    );
  const question = latestQuestion
    ? parseUploadedFiles(extractTextFromMessage(latestQuestion)).cleanContent.trim()
    : "";
  const latestQuestionIndex = latestQuestion ? messages.lastIndexOf(latestQuestion) : -1;
  const awaitingReply =
    (thread.isLoading || isSubmitting) &&
    latestQuestion &&
    !messages.slice(latestQuestionIndex + 1).some((message) => message.type === "ai");
  const citationRegistry =
    citationRegistryOverride ?? thread.values.knowledge_citation_registry ?? [];
  if (thread.isThreadLoading && messages.length === 0) {
    return <MessageListSkeleton />;
  }
  return (
    <Conversation
      className={cn("flex size-full flex-col justify-center", className)}
    >
      <ConversationContent className="mx-auto w-full max-w-(--container-width-md) gap-8 pt-12">
        {groupMessages(messages, (group) => {
          if (group.type === "human" || group.type === "assistant") {
            const message = group.messages[0]!;
            const canDownload = group.type === "assistant" && env.NEXT_PUBLIC_STATIC_WEBSITE_ONLY !== "true" && (
              (!thread.isLoading && !isSubmitting) || messages.indexOf(message) < latestQuestionIndex
            );
            return (
              <div key={group.id} className="w-full">
                <MessageListItem
                  message={message}
                  isLoading={thread.isLoading}
                  citationRegistry={citationRegistry}
                  wordExportThreadId={canDownload ? threadId : undefined}
                />
                {group.type === "assistant" &&
                  group.messages[0] === messages.at(-1) && (
                    <SuggestedQuestions
                      threadId={threadId}
                      messageId={group.id ?? "latest"}
                      question={question}
                      answer={extractTextFromMessage(group.messages[0]!)}
                      enabled={
                        env.NEXT_PUBLIC_STATIC_WEBSITE_ONLY !== "true" &&
                        !thread.isLoading && !thread.isThreadLoading && !isSubmitting
                      }
                    />
                  )}
              </div>
            );
          } else if (group.type === "assistant:clarification") {
            const message = group.messages[0];
            if (message && hasContent(message)) {
              return (
                <MarkdownContent
                  key={group.id}
                  content={extractContentFromMessage(message)}
                  isLoading={thread.isLoading}
                  rehypePlugins={rehypePlugins}
                  citationRegistry={citationRegistry}
                />
              );
            }
            return null;
          } else if (group.type === "assistant:present-files") {
            const files: string[] = [];
            for (const message of group.messages) {
              if (hasPresentFiles(message)) {
                const presentFiles = extractPresentFilesFromMessage(message);
                files.push(...presentFiles);
              }
            }
            return (
              <div className="w-full" key={group.id}>
                {group.messages[0] && hasContent(group.messages[0]) && (
                  <MarkdownContent
                    content={extractContentFromMessage(group.messages[0])}
                    isLoading={thread.isLoading}
                    rehypePlugins={rehypePlugins}
                    className="mb-4"
                    citationRegistry={citationRegistry}
                  />
                )}
                <ArtifactFileList files={files} threadId={threadId} />
              </div>
            );
          } else if (group.type === "assistant:subagent") {
            const tasks = new Set<Subtask>();
            for (const message of group.messages) {
              if (message.type === "ai") {
                for (const toolCall of message.tool_calls ?? []) {
                  if (toolCall.name === "task") {
                    const task: Subtask = {
                      id: toolCall.id!,
                      subagent_type: toolCall.args.subagent_type,
                      description: toolCall.args.description,
                      prompt: toolCall.args.prompt,
                      status: "in_progress",
                    };
                    updateSubtask(task);
                    tasks.add(task);
                  }
                }
              } else if (message.type === "tool") {
                const taskId = message.tool_call_id;
                if (taskId) {
                  const result = extractTextFromMessage(message);
                  if (result.startsWith("Task Succeeded. Result:")) {
                    updateSubtask({
                      id: taskId,
                      status: "completed",
                      result: result
                        .split("Task Succeeded. Result:")[1]
                        ?.trim(),
                    });
                  } else if (result.startsWith("Task failed.")) {
                    updateSubtask({
                      id: taskId,
                      status: "failed",
                      error: result.split("Task failed.")[1]?.trim(),
                    });
                  } else if (result.startsWith("Task timed out")) {
                    updateSubtask({
                      id: taskId,
                      status: "failed",
                      error: result,
                    });
                  } else {
                    updateSubtask({
                      id: taskId,
                      status: "in_progress",
                    });
                  }
                }
              }
            }
            const results: React.ReactNode[] = [];
            for (const message of group.messages.filter(
              (message) => message.type === "ai",
            )) {
              if (hasReasoning(message)) {
                results.push(
                  <MessageGroup
                    key={"thinking-group-" + message.id}
                    messages={[message]}
                    isLoading={thread.isLoading}
                    citationRegistry={citationRegistry}
                  />,
                );
              }
              results.push(
                <div
                  key="subtask-count"
                  className="text-muted-foreground font-norma pt-2 text-sm"
                >
                  {t.subtasks.executing(tasks.size)}
                </div>,
              );
              const taskIds = message.tool_calls?.map(
                (toolCall) => toolCall.id,
              );
              for (const taskId of taskIds ?? []) {
                results.push(
                  <SubtaskCard
                    key={"task-group-" + taskId}
                    taskId={taskId!}
                    isLoading={thread.isLoading}
                    citationRegistry={citationRegistry}
                  />,
                );
              }
            }
            return (
              <div
                key={"subtask-group-" + group.id}
                className="relative z-1 flex flex-col gap-2"
              >
                {results}
              </div>
            );
          }
          return (
            <MessageGroup
              key={"group-" + group.id}
              messages={group.messages}
              isLoading={thread.isLoading}
              citationRegistry={citationRegistry}
            />
          );
        })}
        {awaitingReply && (
          <p role="status" className={cn("text-muted-foreground py-1 text-sm", isSubmitting ? "self-end pr-4" : "self-start")}>
            {isSubmitting ? "正在发送…" : "正在等待回复…"}
          </p>
        )}
        {!thread.isLoading && !isSubmitting && runElapsedSeconds != null && (
          <div className="text-muted-foreground flex items-center gap-1.5 py-1 text-xs">
            <ClockIcon className="size-3.5" />
            <span>耗时 {formatDuration(runElapsedSeconds)}</span>
          </div>
        )}
        <div style={{ height: `${paddingBottom}px` }} />
      </ConversationContent>
    </Conversation>
  );
}
