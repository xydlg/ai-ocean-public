export function operatorBarriers(group, blocks, metadata, points, sequence) {
  if (!metadata?.blocks?.length) return blocks;
  const members = new Map([...group.ids].map((id, i) => [id, group.changes[i]]));
  return blocks.filter((block, i) => {
    const meta = metadata.blocks[i];
    if (!meta || block.at !== meta.at || block.until !== meta.until || Object.hasOwn(block, 'requestHash')) return true;
    const change = members.get(meta.eventId);
    if (!change) return true;
    if (sequence && meta.type === 'created' && block.at >= group.at && block.until <= group.until) {
      group.created++;
      return false;
    }
    if (meta.type !== 'linked' || change.edition !== 'standard' || change.action !== 'bid' ||
        !(metadata.byId.get(meta.eventId)?.linked > 0) || block.until !== block.at + 1000 ||
        block.at < change.at - 1000 || block.at > group.until ||
        change.source === 'platform' && block.at > change.at + 1000) return true;
    // 跨秒联动只在两侧采样之间豁免，不能把已经受影响的读数当作操作前基准。
    return block.at < group.at && points.some(p => p.evidenceAt > block.at && p.evidenceAt <= group.at) ||
      block.until > group.until && points.some(p => {
        const first = p.firstAt ?? p.through;
        return first >= group.until && first < block.until;
      });
  });
}
