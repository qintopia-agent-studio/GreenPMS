import { useEffect, useRef, useState } from "react";
import { assistantImageBytes, assistantImagePixels } from "../../../../packages/contracts/src/assistant.ts";

export function useImageDraft(onError: (error?: string) => void) {
  const [image, setImage] = useState<string>();
  const [reading, setReading] = useState(false);
  const version = useRef(0);
  useEffect(() => () => { version.current++; }, []);
  function clear() {
    version.current++;
    setImage(undefined);
    setReading(false);
  }
  async function select(files: FileList) {
    const file = files[0];
    if (!file) return;
    if (files.length !== 1 || image || reading) return onError("一次只能发一张图片，请先移除已选图片。");
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) return onError("请转换成 JPEG、PNG 或 WebP 后再发送。");
    if (file.size > assistantImageBytes) return onError("图片超过 8 MB，请缩小后再发送。");
    const ticket = ++version.current;
    setReading(true);
    onError();
    try {
      const url = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const preview = new Image();
      preview.src = url;
      await preview.decode();
      if (version.current !== ticket) return;
      if (preview.naturalWidth * preview.naturalHeight > assistantImagePixels) return onError("请使用 2500 万像素以内的图片。");
      setImage(url);
    } catch {
      if (version.current === ticket) onError("无法读取图片，请重新选择。");
    } finally {
      if (version.current === ticket) setReading(false);
    }
  }
  return { image, reading, clear, select };
}
