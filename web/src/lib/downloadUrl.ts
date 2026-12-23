/** 让浏览器把这个地址存下来，不离开当前页。文件名由服务端的 content-disposition 说。 */
export function downloadUrl(url: string): void {
  const link = document.createElement("a");
  link.href = url;
  link.download = "";
  document.body.append(link);
  link.click();
  link.remove();
}
