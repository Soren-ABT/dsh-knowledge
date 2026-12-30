import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { KnowledgeService } from '../knowledge/index.js'
import { inventoryLabel, inventoryOffset, inventoryPage, offsetParameter, outlineIndent } from './inventory.js'
import { modelText } from './render.js'
import { requireBaseEnabled, requireDocumentEnabled, requireServiceMutationAllowed } from './tool-access.js'

function aggregateStats(rows: ReadonlyArray<ReturnType<KnowledgeService['stats']>>): ReturnType<KnowledgeService['stats']> {
  return rows.reduce<ReturnType<KnowledgeService['stats']>>((total, row) => ({
    documentCount: total.documentCount + row.documentCount,
    storedDocCount: total.storedDocCount + row.storedDocCount,
    chunkCount: total.chunkCount + row.chunkCount,
    charCount: total.charCount + row.charCount,
    tokenCount: total.tokenCount + row.tokenCount,
    embedded: total.embedded || row.embedded,
  }), { documentCount: 0, storedDocCount: 0, chunkCount: 0, charCount: 0, tokenCount: 0, embedded: false })
}

export function registerLibraryTools(ctx: Context): void {
  const knowledge = ctx.knowledge
  ctx.tools.register(defineTool({
    name: 'knowledge_list_bases',
    description: 'List enabled bases and counts. Pass baseId for a folder tree with document IDs and status.',
    parameters: {
      baseId: { type: 'string' },
      offset: offsetParameter,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          bases: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                name: { type: 'string', required: true },
                description: { type: 'string', required: true },
                documentCount: { type: 'number', required: true },
                chunkCount: { type: 'number', required: true },
              },
            },
          },
          baseId: { type: 'string' },
          totalItems: { type: 'number' },
          nodes: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                depth: { type: 'number', required: true },
                docId: { type: 'string', required: true },
                title: { type: 'string', required: true },
                type: { type: 'string', required: true },
                status: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (args, value) => {
        if (value.nodes !== undefined) {
          return modelText(inventoryPage(value.nodes, args.offset, 'no documents in this base', node => ({
            id: node.docId,
            label: `${outlineIndent(node.depth)}${node.type === 'directory' ? '📁' : '📄'} ${inventoryLabel(node.title)} [${inventoryLabel(node.status, 48)}]`,
          })))
        }
        return modelText(inventoryPage(value.bases ?? [], args.offset, 'no knowledge bases yet', base => ({
          id: base.id,
          label: `- ${inventoryLabel(base.name)} (${base.documentCount} docs, ${base.chunkCount} chunks)`,
        })))
      },
    },
    async execute(args) {
      inventoryOffset(args.offset)
      if (args.baseId !== undefined) {
        requireBaseEnabled(knowledge, args.baseId)
        const outline = knowledge.listBaseOutline(args.baseId)
        const filterDocs = knowledge.authMode !== 'none' || knowledge.serviceAllowedDocIds([args.baseId]) !== undefined
        const nodes = filterDocs ? outline.nodes.filter(node => knowledge.documentVisibleToService(node.docId)) : outline.nodes
        return { ...outline, totalItems: nodes.length, nodes }
      }
      return {
        bases: knowledge.enabledBases()
          .map(base => ({
            id: base.id,
            name: base.name,
            description: base.description,
            documentCount: base.documentCount,
            chunkCount: base.chunkCount,
          })),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'knowledge_create_base',
    description: 'Create an empty knowledge base.',
    parameters: {
      name: { type: 'string', required: true },
      description: { type: 'string' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          name: { type: 'string', required: true },
        },
      },
      render: (_args, value: { id: string; name: string }) => modelText(`created knowledge base "${value.name}" (id ${value.id})`),
    },
    async execute(args) {
      requireServiceMutationAllowed(knowledge)
      const base = await knowledge.createBase({ name: args.name, description: args.description })
      return { id: base.id, name: base.name }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'knowledge_delete_base',
    description: 'Delete a base, all its documents and chunks. Irreversible.',
    parameters: {
      baseId: { type: 'string', required: true },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { deleted: { type: 'boolean', required: true } } },
      render: () => [{ type: 'text', text: 'deleted knowledge base' }],
    },
    async execute(args) {
      requireServiceMutationAllowed(knowledge)
      requireBaseEnabled(knowledge, args.baseId)
      await knowledge.deleteBase(args.baseId)
      return { deleted: true }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'knowledge_add_document',
    description: 'Index a text document, including embeddings when configured.',
    parameters: {
      baseId: { type: 'string', required: true },
      title: { type: 'string', required: true },
      content: { type: 'string', required: true, description: 'Full text.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          title: { type: 'string', required: true },
          chunkCount: { type: 'number', required: true },
        },
      },
      render: (_args, value: { title: string; chunkCount: number }) => modelText(`added document "${value.title}" (${value.chunkCount} chunks)`),
    },
    async execute(args) {
      requireServiceMutationAllowed(knowledge)
      requireBaseEnabled(knowledge, args.baseId)
      const doc = await knowledge.addTextDocument({ baseId: args.baseId, title: args.title, content: args.content })
      return { id: doc.id, title: doc.title, chunkCount: doc.chunkCount }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'knowledge_list_documents',
    description: 'List document IDs, types, chunk counts and bound directory paths.',
    parameters: {
      baseId: { type: 'string', required: true },
      offset: offsetParameter,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          documents: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                title: { type: 'string', required: true },
                chunkCount: { type: 'number', required: true },
                charCount: { type: 'number', required: true },
                sourceType: { type: 'string', enum: ['text', 'file', 'url', 'directory'], required: true },
                sourcePath: { type: 'string' },
              },
            },
          },
        },
      },
      render: (args, value) => modelText(inventoryPage(value.documents, args.offset, 'no documents in this base', doc => {
        const source = doc.sourceType === 'directory' && doc.sourcePath !== undefined
          ? ` [source=${inventoryLabel(doc.sourcePath, 320)}]` : ''
        return { id: doc.id, label: `- ${inventoryLabel(doc.title)} (${doc.sourceType}, ${doc.chunkCount} chunks)${source}` }
      })),
    },
    async execute(args) {
      inventoryOffset(args.offset)
      requireBaseEnabled(knowledge, args.baseId)
      const filterDocs = knowledge.authMode !== 'none' || knowledge.serviceAllowedDocIds([args.baseId]) !== undefined
      const docs = knowledge.listDocuments(args.baseId, true)
      return {
        documents: (filterDocs ? docs.filter(doc => knowledge.documentVisibleToService(doc.id)) : docs)
          .map(doc => ({
            id: doc.id,
            title: doc.title,
            chunkCount: doc.chunkCount,
            charCount: doc.charCount,
            sourceType: doc.sourceType,
            ...(doc.sourcePath !== undefined ? { sourcePath: doc.sourcePath } : {}),
          })),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'knowledge_delete_document',
    description: 'Delete a document and its chunks. Irreversible.',
    parameters: {
      baseId: { type: 'string', required: true },
      documentId: { type: 'string', required: true },
      recursive: { type: 'boolean', description: 'Required for non-empty directories. Deletes all descendants.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { deleted: { type: 'boolean', required: true } } },
      render: () => [{ type: 'text', text: 'deleted document' }],
    },
    async execute(args) {
      requireServiceMutationAllowed(knowledge)
      const doc = requireDocumentEnabled(knowledge, args.documentId)
      if (doc.baseId !== args.baseId) {
        throw new Error(`document "${doc.title}" does not belong to knowledge base ${args.baseId}`)
      }
      await knowledge.deleteDocument(args.documentId, { recursive: args.recursive === true })
      return { deleted: true }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'knowledge_import_url',
    description: 'Index HTML or raw Markdown from a URL.',
    parameters: {
      baseId: { type: 'string', required: true },
      url: { type: 'string', required: true },
      title: { type: 'string', description: 'Defaults to page title or URL.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          title: { type: 'string', required: true },
          chunkCount: { type: 'number', required: true },
        },
      },
      render: (_args, value: { title: string; chunkCount: number }) => modelText(`imported "${value.title}" (${value.chunkCount} chunks)`),
    },
    async execute(args, exec) {
      requireServiceMutationAllowed(knowledge)
      requireBaseEnabled(knowledge, args.baseId)
      const doc = await knowledge.addUrlDocument({ baseId: args.baseId, url: args.url, title: args.title }, exec.signal)
      return { id: doc.id, title: doc.title, chunkCount: doc.chunkCount }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'knowledge_refresh_url',
    description: 'Re-fetch an imported URL and update in place. Returns changed=false if unchanged.',
    parameters: {
      documentId: { type: 'string', required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          changed: { type: 'boolean', required: true },
          title: { type: 'string', required: true },
          chunkCount: { type: 'number', required: true },
        },
      },
      render: (_args, value: { changed: boolean; title: string; chunkCount: number }) => modelText(value.changed
          ? `refreshed "${value.title}" (${value.chunkCount} chunks)`
          : `"${value.title}" is unchanged`),
    },
    async execute(args) {
      requireServiceMutationAllowed(knowledge)
      requireDocumentEnabled(knowledge, args.documentId)
      return knowledge.refreshUrlDocument(args.documentId)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'knowledge_stats',
    description: 'Document, chunk, character and token counts plus embedding status for one base or all enabled bases.',
    parameters: {
      baseId: { type: 'string' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          documentCount: { type: 'number', required: true },
          chunkCount: { type: 'number', required: true },
          charCount: { type: 'number', required: true },
          tokenCount: { type: 'number', required: true },
          embedded: { type: 'boolean', required: true },
        },
      },
      render: (_args, value: { documentCount: number; chunkCount: number; charCount: number; tokenCount: number; embedded: boolean }) => [
        {
          type: 'text',
          text: `${value.documentCount} docs, ${value.chunkCount} chunks, ${value.charCount} chars, ~${value.tokenCount} tokens, embedded: ${value.embedded}`,
        },
      ],
    },
    async execute(args) {
      if (args.baseId !== undefined) requireBaseEnabled(knowledge, args.baseId)
      const stats = args.baseId !== undefined
        ? knowledge.stats(args.baseId, true)
        : aggregateStats(knowledge.resolveInvocationScope(undefined, true).enabled.map(base => knowledge.stats(base.id, true)))
      return {
        documentCount: stats.documentCount,
        chunkCount: stats.chunkCount,
        charCount: stats.charCount,
        tokenCount: stats.tokenCount,
        embedded: stats.embedded,
      }
    },
  }))
}
