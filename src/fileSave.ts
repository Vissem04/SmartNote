import { getDownloads, isArtifact, isNative } from "./runtime";

/** 파일 저장: 아티팩트 안에서는 downloads 기능(보는 사람이 확인), 아니면 일반 다운로드 */
export async function saveFile(data: Blob, name: string) {
  const filename = name.replace(/[\\/:*?"<>|]/g, "_");
  if (isNative) {
    // 안드로이드 앱: 임시 파일로 쓴 뒤 공유 시트(내 파일·드라이브 저장, 다른 앱으로 보내기)
    const [{ Filesystem, Directory }, { Share }] = await Promise.all([import("@capacitor/filesystem"), import("@capacitor/share")]);
    const base64 = await new Promise<string>((res, rej) => {
      const r = new FileReader();
      r.onload = () => res((r.result as string).split(",")[1]);
      r.onerror = rej;
      r.readAsDataURL(data);
    });
    const { uri } = await Filesystem.writeFile({ path: filename, data: base64, directory: Directory.Cache });
    await Share.share({ title: filename, files: [uri] }).catch(() => {
      /* 사용자가 공유 창을 닫음 */
    });
    return;
  }
  if (isArtifact) {
    const dl = await getDownloads();
    if (!dl) throw new Error("이 화면에서는 파일을 저장할 수 없습니다.");
    try {
      await dl.save({ filename, data });
    } catch (e) {
      if ((e as { code?: string }).code === "declined") return;
      throw new Error("파일을 저장하지 못했습니다.");
    }
    return;
  }
  const url = URL.createObjectURL(data);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
