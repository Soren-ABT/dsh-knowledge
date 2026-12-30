import source from '../../skills/knowledge-research/SKILL.md?raw'

/** Bundle the trusted skill with both runtimes. Retrieved files cannot replace it. */
export const knowledgeSkill = source.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim()
