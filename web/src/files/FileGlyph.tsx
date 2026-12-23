import { File, FileImage, FilePdf } from "@phosphor-icons/react";
import { isImageName } from "./fileModel.ts";

export function FileGlyph({ name }: { name: string }) {
  if (name.toLowerCase().endsWith(".pdf")) return <FilePdf size={13} aria-hidden="true" />;
  if (isImageName(name)) return <FileImage size={13} aria-hidden="true" />;
  return <File size={13} aria-hidden="true" />;
}
