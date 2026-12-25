export function videoSignature(item) {
  const values = [item.signature, item.video_signature, item.video_siganture, item.md5]
    .filter(value => value != null && value !== '');
  if (!values.length) return null;
  let signature;
  for (const value of values) {
    if (typeof value !== 'string' || !/^[a-f0-9]{32}$/iu.test(value) ||
        signature && signature !== value.toLowerCase()) throw new Error('视频文件摘要无法核实');
    signature = value.toLowerCase();
  }
  return signature;
}
