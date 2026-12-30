/** Compact preorder trees. A node stores feature, threshold, right offset.
 * Leaves use a negative feature and a raw contribution. */
export function treeMargin(trees: readonly number[][], input: number[]) {
  let margin = 0
  for (const tree of trees) {
    let p = 0
    while (tree[p] >= 0) p = Math.fround(input[tree[p]]) <= tree[p+1] ? p+3 : tree[p+2]
    margin += tree[p+1]
  }
  return margin
}
