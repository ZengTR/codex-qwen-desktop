/**
 * Composer image attachments → app-server UserInput (image | localImage).
 */

export type ImageAttachment = {
  id: string;
  name: string;
  /** Absolute path when chosen via native dialog → wire as localImage. */
  path?: string;
  /** data: URL for paste/drop and UI preview. */
  dataUrl: string;
  mime: string;
  bytes: number;
};

export type TurnInputPart =
  | { type: "text"; text: string }
  | { type: "image"; url: string; detail?: "auto" | "low" | "high" | "original" }
  | {
      type: "localImage";
      path: string;
      detail?: "auto" | "low" | "high" | "original";
    };

export const MAX_IMAGE_ATTACHMENTS = 6;
export const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;

export function isImageFileName(name: string): boolean {
  return IMAGE_EXT.test(name);
}

export function mimeFromName(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".bmp")) return "image/bmp";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  return "image/png";
}

function uid(): string {
  return `img_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function fileToDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.readAsDataURL(file);
  });
}

export async function attachmentFromFile(file: File): Promise<ImageAttachment> {
  if (!file.type.startsWith("image/") && !isImageFileName(file.name)) {
    throw new Error(`不是图片文件: ${file.name}`);
  }
  if (file.size > MAX_IMAGE_BYTES) {
    throw new Error(`图片过大（>${MAX_IMAGE_BYTES / 1024 / 1024}MB）: ${file.name}`);
  }
  const dataUrl = await fileToDataUrl(file);
  return {
    id: uid(),
    name: file.name || "paste.png",
    dataUrl,
    mime: file.type || mimeFromName(file.name),
    bytes: file.size,
  };
}

export function attachmentFromPicked(opts: {
  path: string;
  dataUrl: string;
  bytes: number;
}): ImageAttachment {
  const name = opts.path.split(/[/\\]/).pop() || "image";
  if (opts.bytes > MAX_IMAGE_BYTES) {
    throw new Error(`图片过大（>${MAX_IMAGE_BYTES / 1024 / 1024}MB）: ${name}`);
  }
  return {
    id: uid(),
    name,
    path: opts.path,
    dataUrl: opts.dataUrl,
    mime: mimeFromName(name),
    bytes: opts.bytes,
  };
}

export function mergeAttachments(
  current: ImageAttachment[],
  next: ImageAttachment[],
): { list: ImageAttachment[]; truncated: boolean } {
  const list = [...current];
  let truncated = false;
  for (const a of next) {
    if (list.length >= MAX_IMAGE_ATTACHMENTS) {
      truncated = true;
      break;
    }
    if (list.some((x) => x.path && a.path && x.path === a.path)) continue;
    list.push(a);
  }
  return { list, truncated };
}

/** Build turn/start `input` array. Images after text. */
export function buildTurnInput(
  text: string,
  images: ImageAttachment[] = [],
): TurnInputPart[] {
  const parts: TurnInputPart[] = [];
  const t = text.trim();
  if (t) parts.push({ type: "text", text: t });
  for (const img of images) {
    if (img.path) {
      parts.push({ type: "localImage", path: img.path, detail: "auto" });
    } else if (img.dataUrl.startsWith("data:")) {
      parts.push({ type: "image", url: img.dataUrl, detail: "auto" });
    }
  }
  return parts;
}

export function formatAttachmentSummary(images: ImageAttachment[]): string {
  if (images.length === 0) return "";
  if (images.length === 1) return `[图片] ${images[0].name}`;
  return `[${images.length} 张图片] ${images.map((i) => i.name).join(", ")}`;
}
