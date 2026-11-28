"use client";

import type { ChatStatus } from "ai";
import {
  CheckIcon,
  GraduationCapIcon,
  MessageCircleIcon,
  PaperclipIcon,
  RocketIcon,
  ZapIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ComponentProps,
} from "react";

import {
  PromptInput,
  PromptInputAttachment,
  PromptInputAttachments,
  PromptInputBody,
  PromptInputButton,
  PromptInputFooter,
  PromptInputSubmit,
  PromptInputTools,
  usePromptInputAttachments,
  type PromptInputMessage,
} from "@/components/ai-elements/prompt-input";
import { useI18n } from "@/core/i18n/hooks";
import { useKnowledgeFiles } from "@/core/knowledge/hooks";
import {
  buildMentionableKnowledgeMaterials,
  resolveSelectedMaterialsFromMentions,
} from "@/core/knowledge/mentions";
import type { SelectedMaterial } from "@/core/knowledge/selection";
import { useUserKnowledgeRecords } from "@/core/knowledge/user-hooks";
import { useModels } from "@/core/models/hooks";
import type { AgentScenario, AgentTier, LocalSettings } from "@/core/settings/local";
import { useEagerUpload } from "@/core/uploads";
import { cn } from "@/lib/utils";

import {
  ModelSelector,
  ModelSelectorContent,
  ModelSelectorInput,
  ModelSelectorItem,
  ModelSelectorList,
  ModelSelectorName,
  ModelSelectorTrigger,
} from "../ai-elements/model-selector";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";

import { KnowledgeMentionTextarea } from "./knowledge-mention-textarea";
import { Tooltip } from "./tooltip";

type ContextShape = LocalSettings["context"];

function PresetIcon({
  scenario,
  tier,
}: {
  scenario: AgentScenario;
  tier: AgentTier;
}) {
  if (scenario === "research" && tier === "ultra") {
    return <RocketIcon className="size-3 text-primary" />;
  }
  if (scenario === "qa" && tier === "ultra") {
    return <ZapIcon className="size-3" />;
  }
  if (scenario === "qa" && tier === "pro") {
    return <MessageCircleIcon className="size-3" />;
  }
  return <GraduationCapIcon className="size-3" />;
}

export function InputBox({
  className,
  disabled,
  autoFocus,
  status = "ready",
  context,
  extraHeader,
  isNewThread,
  threadId,
  selectedMaterials = [],
  onContextChange,
  onSubmit,
  onStop,
  ...props
}: Omit<ComponentProps<typeof PromptInput>, "onSubmit"> & {
  assistantId?: string | null;
  status?: ChatStatus;
  disabled?: boolean;
  context: ContextShape;
  extraHeader?: React.ReactNode;
  isNewThread?: boolean;
  /** Thread ID used to eagerly upload attachments as soon as they are added. */
  threadId?: string | null;
  selectedMaterials?: SelectedMaterial[];
  onContextChange?: (context: ContextShape) => void;
  onSubmit?: (message: PromptInputMessage) => void;
  onStop?: () => void;
}) {
  const { t } = useI18n();
  const [modelDialogOpen, setModelDialogOpen] = useState(false);
  const { models } = useModels();
  const knowledgeFilesQuery = useKnowledgeFiles();
  const userKnowledgeRecordsQuery = useUserKnowledgeRecords();

  const mentionables = useMemo(
    () =>
      buildMentionableKnowledgeMaterials(
        knowledgeFilesQuery.data?.files ?? [],
        userKnowledgeRecordsQuery.data?.records ?? [],
      ),
    [knowledgeFilesQuery.data?.files, userKnowledgeRecordsQuery.data?.records],
  );

  useEffect(() => {
    if (models.length === 0) {
      return;
    }
    const currentModel = models.find((m) => m.name === context.model_name);
    const fallbackModel = currentModel ?? models[0]!;
    const nextModelName = fallbackModel.name;
    if (context.model_name === nextModelName) {
      return;
    }
    onContextChange?.({
      ...context,
      model_name: nextModelName,
    });
  }, [context, models, onContextChange]);

  const selectedModel = useMemo(() => {
    if (models.length === 0) {
      return undefined;
    }
    return models.find((m) => m.name === context.model_name) ?? models[0];
  }, [context.model_name, models]);

  const handleModelSelect = useCallback(
    (model_name: string) => {
      const model = models.find((m) => m.name === model_name);
      if (!model) {
        return;
      }
      onContextChange?.({
        ...context,
        model_name,
      });
      setModelDialogOpen(false);
    },
    [onContextChange, context, models],
  );

  const handlePresetSelect = useCallback(
    (scenario: AgentScenario, tier: AgentTier) => {
      onContextChange?.({
        ...context,
        scenario,
        tier,
      });
    },
    [onContextChange, context],
  );

  // Eagerly upload files the moment they are added (drop or file-dialog).
  // This way files are already on the server by the time the user clicks send.
  const attachments = usePromptInputAttachments();
  const { isUploading } = useEagerUpload(threadId, attachments.files);

  const handleSubmit = useCallback(
    async (message: PromptInputMessage) => {
      if (status === "streaming") {
        onStop?.();
        return;
      }
      const { normalizedText, selectedMaterials } =
        resolveSelectedMaterialsFromMentions(message.text, mentionables);
      const nextText = normalizedText.trim() || message.text.trim();
      // Allow submission when files are attached even without text —
      // the backend will inject the file contents automatically.
      if (!nextText && message.files.length === 0) {
        return;
      }
      onSubmit?.({
        ...message,
        text: nextText,
        selectedMaterials:
          selectedMaterials.length > 0 ? selectedMaterials : undefined,
      });
    },
    [mentionables, onSubmit, onStop, status],
  );
  return (
    <PromptInput
      className={cn(
        "bg-[#fdfbf6] rounded-sm border-2 border-[#7e332e]/20 shadow-[4px_4px_0_rgba(126,51,46,0.05)] transition-all duration-300 ease-out *:data-[slot='input-group']:rounded-sm",
        className,
      )}
      disabled={disabled}
      globalDrop
      multiple
      onSubmit={handleSubmit}
      {...props}
    >
      {extraHeader && (
        <div className="absolute top-0 right-0 left-0 z-10">
          <div className="absolute right-0 bottom-0 left-0 flex items-center justify-center">
            {extraHeader}
          </div>
        </div>
      )}
      <PromptInputAttachments>
        {(attachment) => <PromptInputAttachment data={attachment} />}
      </PromptInputAttachments>
      <PromptInputBody className="z-3 w-full">
        <KnowledgeMentionTextarea
          autoFocus={autoFocus}
          className={cn("w-full font-serif text-stone-800 placeholder:text-stone-400 focus-visible:ring-primary/20")}
          disabled={disabled}
          mentionables={mentionables}
          placeholder={t.inputBox.placeholder}
          selectedMaterials={selectedMaterials}
        />
      </PromptInputBody>
      <PromptInputFooter className="flex">
        <PromptInputTools>
          <AddAttachmentsButton className="px-2!" />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <PromptInputButton
                disabled={Boolean(disabled) || status !== "ready" || isUploading}
                aria-label={t.inputBox.mode}
              >
                <PresetIcon scenario={context.scenario} tier={context.tier} />
                {context.scenario === "research" ? t.inputBox.researchScenario : t.inputBox.qaScenario}
              </PromptInputButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem onSelect={() => handlePresetSelect("qa", "ultra")}>
                {t.inputBox.qaScenario}
                {context.scenario === "qa" && <CheckIcon className="ml-auto size-4" />}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => handlePresetSelect("research", "pro")}>
                {t.inputBox.researchScenario}
                {context.scenario === "research" && <CheckIcon className="ml-auto size-4" />}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </PromptInputTools>
        <PromptInputTools>
          <ModelSelector
            open={modelDialogOpen}
            onOpenChange={setModelDialogOpen}
          >
            <ModelSelectorTrigger asChild>
              <PromptInputButton className="border-stone-200 bg-stone-50/50 hover:bg-stone-100 hover:text-primary transition-colors">
                <ModelSelectorName className="text-xs font-serif font-medium">
                  {selectedModel?.display_name}
                </ModelSelectorName>
              </PromptInputButton>
            </ModelSelectorTrigger>
            <ModelSelectorContent>
              <ModelSelectorInput placeholder={t.inputBox.searchModels} />
              <ModelSelectorList>
                {models.map((m) => (
                  <ModelSelectorItem
                    key={m.name}
                    value={m.name}
                    onSelect={() => handleModelSelect(m.name)}
                  >
                    <ModelSelectorName>{m.display_name}</ModelSelectorName>
                    {m.name === context.model_name ? (
                      <CheckIcon className="ml-auto size-4" />
                    ) : (
                      <div className="ml-auto size-4" />
                    )}
                  </ModelSelectorItem>
                ))}
              </ModelSelectorList>
            </ModelSelectorContent>
          </ModelSelector>
          <PromptInputSubmit
            className="rounded-sm bg-primary text-white hover:bg-primary/90 shadow-[2px_2px_0_rgba(126,51,46,0.2)] active:translate-x-0.5 active:translate-y-0.5 active:shadow-none transition-all"
            disabled={Boolean(disabled) || isUploading}
            variant="ghost" // Using ghost to ignore parent outline variants
            status={isUploading ? "submitted" : status}
          />
        </PromptInputTools>
      </PromptInputFooter>
      {!isNewThread && (
        <div className="bg-background absolute right-0 -bottom-[17px] left-0 z-0 h-4"></div>
      )}
    </PromptInput>
  );
}

function AddAttachmentsButton({ className }: { className?: string }) {
  const { t } = useI18n();
  const attachments = usePromptInputAttachments();
  return (
    <Tooltip content={t.inputBox.addAttachments}>
      <PromptInputButton
        className={cn(
          "px-2! border-stone-200 bg-stone-50/50 hover:bg-stone-100 hover:text-primary transition-colors",
          className,
        )}
        onClick={() => attachments.openFileDialog()}
      >
        <PaperclipIcon className="size-3" />
      </PromptInputButton>
    </Tooltip>
  );
}
