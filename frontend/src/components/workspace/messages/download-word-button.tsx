import { DownloadIcon, Loader2Icon } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { useI18n } from "@/core/i18n/hooks";

import { Tooltip } from "../tooltip";

export function DownloadWordButton({
  threadId,
  messageId,
}: {
  threadId: string;
  messageId: string;
}) {
  const { t } = useI18n();
  const [downloading, setDownloading] = useState(false);

  const download = async () => {
    setDownloading(true);
    try {
      const url = `/api/secure-langgraph/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/word`;
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      const filenameHeader = response.headers.get("content-disposition");
      const encodedName = filenameHeader?.match(
        /filename\*=UTF-8''([^;]+)/i,
      )?.[1];
      const filename = encodedName
        ? decodeURIComponent(encodedName)
        : "answer.docx";
      const href = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = href;
      link.download = filename;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(href), 1000);
    } catch {
      toast.error(t.wordExport.failed);
    } finally {
      setDownloading(false);
    }
  };

  return (
    <Tooltip
      content={downloading ? t.wordExport.downloading : t.wordExport.download}
    >
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        aria-label={
          downloading ? t.wordExport.downloading : t.wordExport.download
        }
        aria-busy={downloading}
        disabled={downloading}
        onClick={() => void download()}
      >
        {downloading ? (
          <Loader2Icon className="size-3.5 animate-spin" />
        ) : (
          <DownloadIcon className="size-3.5" />
        )}
      </Button>
    </Tooltip>
  );
}
