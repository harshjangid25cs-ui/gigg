/**
 * Re-encodes JPEG/PNG/WebP image files through an offscreen HTMLCanvasElement
 * to strip EXIF/GPS/camera metadata on the client before R2 presigned upload.
 * Falls back gracefully to the original File when canvas/bitmap APIs are unavailable.
 */
export async function stripImageExifToFile(file: File): Promise<File> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return file;
  }

  const mime = file.type.split(";")[0]?.trim().toLowerCase() ?? "";
  if (
    mime !== "image/jpeg" &&
    mime !== "image/png" &&
    mime !== "image/webp"
  ) {
    return file;
  }

  try {
    let width = 0;
    let height = 0;
    let drawSource: CanvasImageSource;
    let cleanup: (() => void) | undefined;

    if (typeof createImageBitmap === "function") {
      const bitmap = await createImageBitmap(file);
      width = bitmap.width;
      height = bitmap.height;
      drawSource = bitmap;
      cleanup = () => {
        if (typeof bitmap.close === "function") {
          bitmap.close();
        }
      };
    } else if (typeof Image !== "undefined" && typeof URL.createObjectURL === "function") {
      const url = URL.createObjectURL(file);
      try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error("Image decode failed"));
          el.src = url;
        });
        width = img.naturalWidth || img.width;
        height = img.naturalHeight || img.height;
        drawSource = img;
      } finally {
        URL.revokeObjectURL(url);
      }
    } else {
      return file;
    }

    try {
      if (width <= 0 || height <= 0) {
        return file;
      }

      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        return file;
      }

      ctx.drawImage(drawSource, 0, 0, width, height);

      const blob = await new Promise<Blob | null>((resolve) => {
        canvas.toBlob((out) => resolve(out), mime, 0.92);
      });

      if (!blob || blob.size <= 0) {
        return file;
      }

      return new File([blob], file.name, {
        type: mime,
        lastModified: file.lastModified,
      });
    } finally {
      if (cleanup) {
        cleanup();
      }
    }
  } catch {
    return file;
  }
}
