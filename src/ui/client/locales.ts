/**
 * Dictionary for the knowledge panel (zh / en). Keys are used as
 * `t('nav')` through the locale service's bound translate.
 * @module dsh-knowledge/client/locales
 */

export type KnowledgeKey =
  | 'mineruDevice' | 'mineruDeviceAuto' | 'mineruDeviceCpu' | 'mineruAutoHint' | 'mineruCpuHint' | 'mineruDeviceApply'
  | 'mineruGpuPlan' | 'mineruCpuPlan' | 'mineruLegacyDevice' | 'mineruDeviceMismatch'
  | 'mineruRunningDevice' | 'mineruLastDevice' | 'mineruCuda' | 'mineruNoGpu' | 'mineruLowMemory' | 'mineruRuntimeUnavailable' | 'mineruCudaFailed'
  | 'mineruPreviousReady' | 'mineruBadDependencies' | 'mineruUnsupportedSchema' | 'mineruSchemaVersion' | 'mineruIncompatibleService'
  | 'mineruNoConnection' | 'mineruProbeTimeout' | 'mineruProbeFailed' | 'mineruBadProbeResult' | 'mineruStartTimeout' | 'mineruPrepFailed' | 'mineruPrepCanceled'
  | 'readerLiteral' | 'readerLiteralHint' | 'readerOthers'
  | 'readerScope' | 'readerPassage' | 'readerQuoteNumber'
  | 'readerCopyPassage' | 'readerCopied' | 'readerCopyError' | 'readerJumpPage' | 'readerRaw'
  | 'readerTabs' | 'readerCloseTab' | 'readerAsk' | 'readerDraftError' | 'readerDraftDone'
  | 'readerFootnotes' | 'readerExact' | 'readerCopy' | 'readerSelectionLong'
  | 'readerFull' | 'readerFind' | 'readerEarlierText' | 'readerLaterText' | 'readerEnd' | 'readerUnplaced'
  | 'readerRebuilt' | 'readerNoLayer' | 'readerPrevMatch' | 'readerNextMatch' | 'readerNoResults' | 'readerToAnswer'
  | 'retrievedPassages' | 'openPassage' | 'morePassages' | 'fewerPassages' | 'backToReply' | 'readerTitle'
  | 'readerHint' | 'readerExcerpt' | 'readerPdf' | 'readerChunk' | 'readerPartial' | 'readerMissing'
  | 'readerSetPosition' | 'readerEarlier' | 'readerLater'
  | 'readerDocument' | 'readerJump'
  | 'readerStale' | 'readerLimit' | 'readerBusy' | 'readerFailed' | 'readerLoading' | 'readerNoPage'
  | 'readerText' | 'readerHeading' | 'readerBlock' | 'readerPageOnly' | 'readerPrev' | 'readerNext' | 'readerZoom'
  | 'readerFindPart' | 'readerFindingPart'
  | 'readerRecordedPages' | 'readerBackToQuote' | 'readerBackToPassage'
  | 'readerFit' | 'readerPages' | 'readerRetry' | 'readerUntitled' | 'readerContext' | 'readerBound' | 'readerPart'
  | 'mineruLocalOption' | 'mineruLocalDesc' | 'mineruLocalUrl' | 'mineruLocalKey'
  | 'mineruTier' | 'mineruFlash' | 'mineruBasic' | 'mineruStandard' | 'mineruAdvanced'
  | 'processorCheck' | 'processorChecking' | 'processorCheckSaved' | 'processorCheckSuccess'
  | 'processingTimeout' | 'structuredChunking' | 'structuredChunkingHint'
  | 'processingInfo' | 'processingComplete' | 'processingPartial' | 'processingUnknown' | 'processingReused'
  | 'reparseDocument' | 'rechunkDocument' | 'evidence' | 'evidenceEmpty' | 'evidenceNext'
  | 'pythonDetect' | 'pythonPath' | 'pythonVerify' | 'pythonChoose' | 'pythonEligible' | 'pythonMissing' | 'pythonLimited' | 'pythonHint' | 'pythonStages' | 'pythonRemembered' | 'pythonRefreshHint' | 'pythonManualHint' | 'pythonOtherDetected' | 'pythonDetectedDetails' | 'pythonSource' | 'pythonVersion' | 'pythonArchitecture' | 'pythonStepInterpreter' | 'pythonStepEnvironment' | 'pythonStepDependencies' | 'pythonStepInference' | 'pythonReasonProbe' | 'pythonReasonVersion' | 'pythonReasonImplementation' | 'pythonReasonArchitecture' | 'pythonReasonPrerelease' | 'pythonReasonThreaded' | 'pythonReasonVenv' | 'pythonReasonPip'
  | 'evidenceBack' | 'evidenceRetry' | 'mineruDeployTitle' | 'mineruDeployDescription' | 'mineruDeployRoot' | 'mineruDeployExisting' | 'mineruDeployBrowse' | 'mineruDeployCheck' | 'mineruDeployChecking' | 'mineruDeployTotal' | 'mineruDeployReuse' | 'mineruDeployRemaining' | 'mineruDeployUnknownRuntime' | 'mineruDeployIncomplete' | 'mineruDeploySpace' | 'mineruDeployPreflightOnly' | 'mineruDownloadSource' | 'mineruPythonSource' | 'mineruPythonSourceHint' | 'mineruSaveSource' | 'mineruCurrentInstall'
  | 'mineruPhaseAbsent' | 'mineruPhaseEnvironment' | 'mineruPhaseProbe' | 'mineruPhaseReady' | 'mineruPhaseInterrupted' | 'mineruServiceRunning' | 'mineruServiceStarting' | 'mineruServiceStopping' | 'mineruServiceError' | 'mineruServiceStopped' | 'mineruCancelTask' | 'mineruStart' | 'mineruStop' | 'mineruUse' | 'mineruApplied' | 'mineruExternalCopy' | 'mineruPrepare' | 'mineruManagedPreview' | 'mineruConfirmPreparation' | 'mineruNotNow' | 'mineruConfirm'
  | 'sourcePage' | 'sourceBlock' | 'sourceRegion' | 'sourceAsset' | 'sourceUnavailable'
  | 'stageQueued' | 'stageChecking' | 'stageUploading' | 'stageParsing' | 'stageDownloading'
  | 'stageNormalizing' | 'stageIndexing' | 'stageCompleted' | 'stageFailed' | 'stageCanceled'
  | 'nav'
  | 'newBase'
  | 'baseName'
  | 'baseDescription'
  | 'create'
  | 'cancel'
  | 'save'
  | 'delete'
  | 'rename'
  | 'renameDoc'
  | 'confirmDeleteBase'
  | 'documents'
  | 'addText'
  | 'textTitlePlaceholder'
  | 'textContentPlaceholder'
  | 'textContentLabel'
  | 'addTextButton'
  | 'addDocument'
  | 'tabText'
  | 'tabFile'
  | 'tabUrl'
  | 'uploadAll'
  | 'queuedFiles'
  | 'processing'
  | 'searchBases'
  | 'searchDirectory' | 'noMatchingDocuments' | 'clearDirectoryFilter' | 'pageNavigation'
  | 'directorySearchPlaceholder' | 'directoryMatches' | 'baseStatistics' | 'clearBaseFilter'
  | 'pageFirst' | 'pagePrevious' | 'pageNext' | 'pageLast' | 'pageJump' | 'chunkPageChanged' | 'rowActions'
  | 'noDocsHint'
  | 'baseSettings'
  | 'editBase'
  | 'confirmDeleteDoc'
  | 'uploaded'
  | 'importFailed'
  | 'tooManyFiles'
  | 'listEndReached'
  | 'unsupportedFilesSkipped'
  | 'resolvingConflict'
  | 'statusPending'
  | 'errorInterrupted'
  | 'errorDimensionMismatch'
  | 'errorParseFailed'
  | 'errorEmbeddingProvider'
  | 'fileTooLarge'
  | 'noSupportedFiles'
  | 'skippedFiles'
  | 'bulkReindexSkipped'
  | 'bulkReindexNone'
  | 'dragToUpload'
  | 'pdfTooLarge' | 'pdfDownload'
  | 'pdfPreviewFailed'
  | 'ocrTitle'
  | 'ocrDesc'
  | 'ocrDownload'
  | 'ocrRemove'
  | 'processorBuiltinDesc'
  | 'processorMineruDesc'
  | 'perBaseHint'
  | 'scopeBase'
  | 'scopeGlobal'
  | 'scopeBaseHint'
  | 'scopeGlobalHint'
  | 'effectiveConfig'
  | 'uploadFile'
  | 'uploadButton'
  | 'dragHint'
  | 'importUrl'
  | 'urlPlaceholder'
  | 'urlDesc'
  | 'urlHelp'
  | 'importUrlButton'
  | 'reindex'
  | 'reindexButton'
  | 'reindexDone'
  | 'refreshUrl'
  | 'urlRefreshed'
  | 'urlUnchanged'
  | 'chunks'
  | 'chunkExpand'
  | 'chunkCollapse'
  | 'chunksExpandAll'
  | 'chunksCollapseAll'
  | 'preview'
  | 'rawText'
  | 'close'
  | 'search'
  | 'searchPlaceholder'
  | 'searchButton'
  | 'searchMode'
  | 'vectorIndex'
  | 'vectorIndexHint'
  | 'vectorExact'
  | 'vectorCompact'
  | 'vectorInt8'
  | 'vectorMixed'
  | 'vectorRescored'
  | 'vectorForceExact'
  | 'modeAuto'
  | 'modeHybrid'
  | 'modeVector'
  | 'modeLexical'
  | 'searchModeHint'
  | 'threshold'
  | 'settings'
  | 'advancedSettings'
  | 'embeddingProvider'
  | 'providerOpenAI'
  | 'providerOllama'
  | 'providerNone'
  | 'embeddingBaseUrl'
  | 'embeddingModel'
  | 'embeddingApiKey'
  | 'chunkSize'
  | 'chunkOverlap'
  | 'topK'
  | 'mmrDiversity'
  | 'rrfVectorWeight'
  | 'rrfVectorWeightHint'
  | 'siblingChunks'
  | 'siblingChunksHint'
  | 'batchSize'
  | 'embeddingBatchHint'
  | 'embeddingEffectiveBatch'
  | 'modelRuntimeUnloaded'
  | 'modelRuntimeLoading'
  | 'modelRuntimeLoaded'
  | 'modelRuntimeError'
  | 'modelFilesReady'
  | 'modelFilesValidating'
  | 'modelIdleEconomy'
  | 'modelIdleWarm'
  | 'modelIdleResident'
  | 'directoryRescan'
  | 'directoryScanProgress'
  | 'pdfFormatUnknown'
  | 'directoryScanReconnecting'
  | 'directoryScanUnconfirmed'
  | 'directoryBind'
  | 'directoryUnboundHint'
  | 'sourceDetails'
  | 'directorySyncInterval'
  | 'directorySyncManual'
  | 'directorySyncMinutes'
  | 'directoryLastSync'
  | 'stats'
  | 'statsDocs'
  | 'statsSourceDocs'
  | 'statsStoredDocs'
  | 'statsSourceDocsTitle'
  | 'statsStoredDocsTitle'
  | 'statsChunks'
  | 'statsChars'
  | 'estimatedSize' | 'estimatedSizeHint'
  | 'statsTokens'
  | 'statsDims'
  | 'dimensionProbeFailed'
  | 'dimensionProbing'
  | 'embedded'
  | 'notEmbedded'
  | 'noBases'
  | 'noMatchingBases' | 'firstBaseTitle' | 'firstBaseHint' | 'firstUploadHint' | 'importTargetChanged'
  | 'selectBase'
  | 'noDocuments'
  | 'docCount'
  | 'chunkCount'
  | 'tabDir'
  | 'tabPath'
  | 'pathDesc'
  | 'sourcePathEdit'
  | 'sourcePathPrompt'
  | 'pathImportPartial'
  | 'dirPlaceholder'
  | 'importDirButton'
  | 'conflictTitle'
  | 'conflictMessage'
  | 'keepAll'
  | 'replace'
  | 'rerankModel'
  | 'baseRerankEnabled' | 'baseRerankEnabledHint'
  | 'rerankBaseUrl'
  | 'rerankApiKey'
  | 'rerankHint'
  | 'modelLabel'
  | 'elapsed'
  | 'reranked'
  | 'recallTest'
  | 'addSource'
  | 'docProcessing'
  | 'docProcessingHint'
  | 'processorBuiltin'
  | 'smartChunk'
  | 'smartChunkHint'
  | 'semanticChunk'
  | 'semanticChunkHint'
  | 'semanticChunkThreshold'
  | 'semanticChunkThresholdHint'
  | 'chunkTokenLimit'
  | 'chunkTokenLimitHint'
  | 'conflictStrategy'
  | 'conflictStrategyHint'
  | 'conflictRename'
  | 'conflictReplace'
  | 'conflictKeep'
  | 'urlRefreshHours'
  | 'urlRefreshHoursHint'
  | 'resumeInterrupted'
  | 'autoRetrieve'
  | 'autoRetrieveHint'
  | 'autoRetrieveCitation'
  | 'autoRetrieveCitationHint'
  | 'injectUsagePrompt'
  | 'injectUsagePromptHint'
  | 'autoRetrieveWeight'
  | 'autoRetrieveWeightHint'
  | 'localWorkerIdleTimeoutMs'
  | 'localWorkerIdleTimeoutMsHint'
  | 'resumeInterruptedHint'
  | 'imageCaptionHint'
  | 'imageCaptionOff'
  | 'imageCaptionOpenAI'
  | 'imageCaptionOllama'
  | 'cacheDirTitle'
  | 'cacheDirHint'
  | 'cacheDirBrowse'
  | 'cacheDirMigrate'
  | 'cacheDirOpen'
  | 'cacheDirSaved'
  | 'cacheDirMigrateNone'
  | 'ollamaTitle'
  | 'ollamaDesc'
  | 'ollamaInstalledTitle'
  | 'ollamaNeedInstall'
  | 'ollamaRefresh'
  | 'ollamaPull'
  | 'ollamaRecommended'
  | 'ollamaEmbeddingHint'
  | 'ollamaVisionHint'
  | 'ollamaDelete'
  | 'ollamaConfirmDelete'
  | 'chunkSeparator'
  | 'chunkSeparatorHint'
  | 'retrievalTuning'
  | 'reset'
  | 'viewSource'
  | 'viewChunks'
  | 'more'
  | 'chunkChangeWarning'
  | 'topKHint'
  | 'thresholdHint'
  | 'providerLocal'
  | 'noLocalModelsReady'
  | 'noOllamaModels'
  | 'selectModelPlaceholder'
  | 'ollamaUnreachable'
  | 'embeddingSwitchWarning'
  | 'staleModelSuffix'
  | 'localModelStatusLabel'
  | 'goToSettings'
  | 'loadingModelSettings' | 'failedModelSettings'
  | 'localModelDownloadingTitle'
  | 'localModelNotReadyTitle'
  | 'localModelNotReadyHint'
  | 'localModelErrorTitle'
  | 'openFolder'
  | 'conflictDialogTitle'
  | 'conflictDialogMessage'
  | 'conflictKeepAll'
  | 'conflictReplaceAll'
  | 'conflictSkipped'
  | 'localModelHint'
  | 'localModelReady'
  | 'localModelDownloading'
  | 'localModelError'
  | 'localModelsNav'
  | 'localModelsTitle'
  | 'localModelsDesc'
  | 'localModelDownload'
  | 'localModelRetry'
  | 'localModelRemove'
  | 'localModelConfirmRemove'
  | 'localModelAdded'
  | 'localModelCancel'
  | 'customModelTitle'
  | 'customModelTask'
  | 'customModelRepoId'
  | 'customEmbeddingHint'
  | 'customRerankHint'
  | 'customTokenizerHint'
  | 'customModelAccept'
  | 'customModelAdd'
  | 'modelEmbedding'
  | 'modelReranking'
  | 'modelTokenizer'
  | 'modelDimensions'
  | 'modelPooling'
  | 'tokenizerText'
  | 'tokenizerPreview'
  | 'tokenizerPreviewing'
  | 'tokenizerCount'
  | 'tokenizerTruncated'
  | 'tokenizerPreviewHint'
  | 'localModelSettings'
  | 'localModelRefresh'
  | 'localModelLoading'
  | 'modelRevalidate'
  | 'modelLastValidated'
  | 'modelRevision'
  | 'ollamaOpen'
  | 'ollamaClose'
  | 'hfMirrorSaved'
  | 'tokenizerPath'
  | 'tokenizerPathHint'
  | 'officialSupport'
  | 'experimentalSupport'
  | 'localRerankTimeoutMs'
  | 'localRerankTimeoutHint'
  | 'hfMirror'
  | 'hfMirrorHint'
  | 'hfMirrorSave'
  | 'newGroup'
  | 'groupName'
  | 'renameGroup'
  | 'ungrouped'
  | 'recallHistory'
  | 'recallEmptyTitle'
  | 'recallEmptyDesc'
  | 'recallSearching'
  | 'recallResultsSuffix'
  | 'recallTopScore'
  | 'recallRelevance'
  | 'recallGroupByDocument' | 'recallGroupByDocumentHint' | 'recallSimilarity'
  | 'recallSemantic' | 'recallMultiHop' | 'recallLinked' | 'recallAdaptiveFusion' | 'recallGraphFusion'
  | 'recallRequireEvidence' | 'recallInsufficient' | 'recallEvidenceUnavailable'
  | 'recallNoMatches' | 'recallNoMatchesHint' | 'recallCopyFailed'
  | 'recallUnavailable' | 'recallFallback' | 'recallRerankFailed'
  | 'recallCopy'
  | 'recallExpand'
  | 'recallCollapse'
  | 'recallHistoryClear'
  | 'recallHistoryRemove'
  | 'backToParent'
  | 'back'
  | 'ready'
  | 'updatedAtText'
  | 'updatedAtColumn'
  | 'moveToGroup'
  | 'confirmDeleteGroup'
  | 'selected'
  | 'bulkReindex'
  | 'bulkDelete'
  | 'type'
  | 'status'
  | 'selectAll'
  | 'selectionChanged'
  | 'noResults'
  | 'embeddingFailed'
  | 'confirmBulkDelete'
  | 'noLocalModels'
  | 'lexicalOnly'
  | 'lexicalOnlyHint'
  | 'embeddingNotConfigured'
  | 'rebuildBase'
  | 'rebuildLocalCopy'
  | 'rebuildHint'
  | 'previewTruncated'
  | 'chunksTruncated'
  | 'firstUploadTitle'
  | 'emptyFolder'
  | 'statusProcessing'
  | 'statusParsing'
  | 'statusImporting'
  | 'restoreHint'
  | 'restoreKeepModel'
  | 'modelId'
  | 'baseUrlLabel'
  | 'apiKeyLabel'
  | 'loadMore'
  | 'kbInvocation'
  | 'kbOn'
  | 'kbOff'
  | 'kbAll'
  | 'kbNone'
  | 'kbSelectedCount'
  | 'kbScopeHint'
  | 'dragResize'
  | 'loadMoreChunks'
  | 'timeJustNow'
  | 'timeMinutes'
  | 'timeHours'
  | 'timeDays'
  | 'cacheDirPickUnavailable'
  | 'cacheDirOpenUnavailable'
  | 'cacheDirMigrated'
  | 'mineruOption'
  | 'mineruHostPlaceholder'
  | 'visionModelPlaceholder'
  | 'captionBaseUrlOllamaPlaceholder'
  | 'captionBaseUrlPlaceholder'
  | 'citationSource'
  | 'confirmCascadeDeleteTitle'
  | 'confirmCascadeDelete'
  | 'confirmCascadeBulkDeleteTitle'
  | 'confirmCascadeBulkDelete'
  | 'cascadeImpactDirectories'
  | 'cascadeImpactFiles'
  | 'cascadeImpactChunks'
  | 'cascadeImpactSnapshots'
  | 'cascadeDeleteConfirm'
  | 'syncCreated'
  | 'syncUpdated'
  | 'syncDeleted'
  | 'syncUnchanged'
  | 'syncFailed'
  | 'syncNoChanges'
  | 'statusPollFailed'
  | 'error'

/** Bound translate over the knowledge dictionary. */
export type Translate = (key: KnowledgeKey) => string

export const zh: Record<KnowledgeKey, string> = {
  mineruPreviousReady: '本次准备未完成。仍可使用上次通过验证的安装。',
  mineruBadDependencies: 'MinerU 和 DocVortex 的安装版本与部署要求不符。请检查 Python 包下载源，重新预检并准备环境。',
  mineruUnsupportedSchema: '解析结果格式不兼容。需要 docvortex.middle 2.0 或 2.1。请核对 MinerU 和 DocVortex 版本后重新预检。',
  mineruSchemaVersion: '收到的格式版本',
  mineruIncompatibleService: '请确认本地服务支持 MinerU 4.x V1 接口、Basic 档位、文件上传和 ZIP 输出。',
  mineruNoConnection: '无法完成与本地 MinerU 服务的通信。请检查服务日志和端口占用后重试。',
  mineruProbeTimeout: '测试 PDF 解析超时。请检查本地服务日志和可用资源后重试。',
  mineruProbeFailed: '测试 PDF 未能正确解析。请检查模型文件和本地服务日志。',
  mineruBadProbeResult: '测试 PDF 的解析结果未通过校验。请检查本地服务版本和输出格式。',
  mineruStartTimeout: '等待本地 MinerU 服务启动超时。请检查端口占用和本地服务日志。',
  mineruPrepFailed: '部署准备失败。已保留校验通过的模型和部分下载，请重新预检后再试。',
  mineruPrepCanceled: '操作已取消。已保留校验通过的模型和部分下载。',
  readerLiteral: '回答中的引文', readerLiteralHint: '引文与检索片段逐字匹配，请结合原文核对结论。', readerOthers: '其他检索片段',
  readerScope: '查看范围', readerPassage: '检索片段', readerQuoteNumber: '引文 {n}',
  readerCopyPassage: '复制高亮文字', readerCopied: '已复制', readerCopyError: '复制失败，请选中文字手动复制。',
  readerJumpPage: '输入页码，按回车跳转', readerRaw: '查看源码',
  readerTabs: '本轮文档', readerCloseTab: '关闭 {title}', readerAsk: '引用追问',
  readerFull: '全文', readerFind: '在文档中查找', readerEarlierText: '加载上文', readerLaterText: '加载下文', readerEnd: '文末',
  readerUnplaced: '无法唯一定位原文，已从文首打开。', readerRebuilt: '按已索引的片段顺序还原，段落可能重叠。',
  readerNoLayer: '此页没有可选择的文字，请切换到全文查看解析结果。', readerPrevMatch: '上一处', readerNextMatch: '下一处',
  readerNoResults: '无匹配', readerToAnswer: '定位到回答中的来源',
  readerDraftError: '当前无法加入草稿，请复制选中文字。', readerDraftDone: '已加入当前对话草稿',
  readerFootnotes: '脚注', readerExact: '原文摘录', readerCopy: '复制', readerSelectionLong: '选区过长，请选取 4096 个字符以内的内容。',
  retrievedPassages: '本轮检索', openPassage: '查看《{title}》索引块 {n}', morePassages: '另 {n} 段',
  readerSetPosition: '本轮 {n} / {count}', readerEarlier: '上一条检索结果', readerLater: '下一条检索结果',
  readerDocument: '文档 {n}', readerJump: '切换来源',
  fewerPassages: '收起', backToReply: '返回回答', readerTitle: '知识库来源', readerUntitled: '未命名材料',
  readerHint: '检索结果可能包含反例或旧版本，请对照原文判断。', readerExcerpt: '摘录', readerPdf: 'PDF 原页',
  readerChunk: '索引块 {n}', readerPartial: '这份文件仅完成了部分解析。', readerMissing: '当前无法查看，资料可能已移除或不在启用范围内。',
  readerStale: '原件或索引已变化。请重新检索后核对，避免引用旧版本。',
  readerLimit: '原件超过 24 MiB。仍可核对摘录。', readerBusy: '另一页正在生成，请稍后重试。',
  readerFailed: '暂时无法读取这份资料。', readerLoading: '正在读取来源…', readerRetry: '重试',
  readerPart: '片段 {n}', readerNoPage: '本页未定位到唯一摘录，可翻页核对。', readerText: '已在原页定位到摘录文字。',
  readerHeading: '已定位到唯一一行标题文字。索引中的 ## 标记未计入匹配。',
  readerFindPart: '按段查找 PDF 原页', readerFindingPart: '查找范围为摘录的第 {n} 段。',
  readerRecordedPages: '摘录涉及 {count} 页', readerBackToQuote: '回到引文', readerBackToPassage: '回到摘录位置',
  readerBlock: '标出的是解析时记录的区块范围。', readerPageOnly: '解析结果只记录了页码。',
  readerPrev: '上一页', readerNext: '下一页', readerZoom: '放大', readerFit: '适应宽度', readerPages: '第 {n} 页，共 {count} 页',
  readerContext: '高亮为本轮检索返回的文字，灰色为相邻原文。', readerBound: '最多展示 {n} 个检索片段。',
  mineruLocalOption: 'MinerU（本地 / 自部署 V1）',
  mineruLocalDesc: '文件只发送到此自部署地址。服务需独立安装；此插件不下载模型，也不会自动转到云端。由 MinerU 提供解析。',
  mineruLocalUrl: '服务地址', mineruLocalKey: '服务密钥（可选）', mineruTier: '解析档位',
  mineruFlash: '极速 flash · 原生文档 / 预览', mineruBasic: '基础 basic · CPU OCR、表格、公式',
  mineruStandard: '标准 standard · 小模型 + VLM', mineruAdvanced: '高级 advanced · 更多推理计算',
  processorCheck: '测试已保存配置', processorChecking: '正在连接…',
  processorCheckSaved: '先保存处理器配置，再测试连接。测试只检查服务能力，不上传文件。',
  processorCheckSuccess: '连接成功', processingTimeout: '文档处理总超时（毫秒）',
  structuredChunking: '按文档结构切块', structuredChunkingHint: '仅对含结构信息的文档保留表格、公式和图注单元；普通文本沿用原切块方式。',
  processingInfo: '解析来源', processingComplete: '完整', processingPartial: '部分解析', processingUnknown: '完整性未知',
  processingReused: '复用了已有证据', reparseDocument: '重新解析源文件', rechunkDocument: '复用解析结果重新切块',
  evidence: '结构证据', evidenceEmpty: '此文档没有可用的结构证据。', evidenceNext: '继续读取',
  evidenceBack: '上一段', evidenceRetry: '重新加载',
  mineruDeployTitle: 'MinerU 本地解析 · 部署预检',
  mineruDevice: '解析设备', mineruDeviceAuto: '自动选择', mineruDeviceCpu: '仅使用 CPU',
  mineruAutoHint: '有兼容的 NVIDIA GPU 且显存充足时尝试使用 CUDA，无法启用时自动使用 CPU。',
  mineruCpuHint: '使用 CPU 解析，不下载 GPU 运行时。',
  mineruDeviceApply: '更改后需重新预检并准备环境。直接启动服务会沿用原设置。',
  mineruGpuPlan: '自动选择。将尝试额外下载 onnxruntime-gpu {version}，不安装显卡驱动、CUDA 或 cuDNN。首次验证可能需要几十秒编译。启动时若显存不足或 GPU 不可用，会自动使用 CPU。',
  mineruCpuPlan: '自动选择。当前环境不满足 GPU 安装条件，本次使用 CPU。',
  mineruLegacyDevice: '当前服务未报告设备选择，将沿用原部署方式。',
  mineruDeviceMismatch: '服务未确认所选设备。请检查插件版本，更新后重新预检。',
  mineruRunningDevice: '当前运行设备', mineruLastDevice: '上次运行设备', mineruCuda: 'GPU（CUDA，部分运算使用 CPU）',
  mineruNoGpu: '未检测到可用的 NVIDIA GPU。',
  mineruLowMemory: '可用显存不足 2,048 MiB。释放显存并重启托管服务后会再次尝试 GPU。',
  mineruRuntimeUnavailable: 'GPU 运行时不可用。请检查 Python 包下载源和 CUDA 依赖。',
  mineruCudaFailed: 'CUDA 运行失败。请检查显卡驱动、CUDA、cuDNN 和部署目录下的 cuda-cache 写入权限。',
  mineruDownloadSource: '模型下载源',
  mineruPythonSource: 'Python 包下载源', mineruPythonSourceHint: '用于独立 MinerU 环境，默认使用官方 PyPI。只接受 HTTPS 地址；修改后请保存并重新预检。', mineruSaveSource: '保存下载源',
  mineruCurrentInstall: '当前已验证安装目录',
  mineruPhaseAbsent: '尚未部署', mineruPhaseEnvironment: '准备隔离环境', mineruPhaseProbe: '测试 PDF 解析中', mineruPhaseReady: '已通过解析自检', mineruPhaseInterrupted: '上次任务中断，需重新预检',
  mineruServiceRunning: '服务运行中', mineruServiceStarting: '服务启动中', mineruServiceStopping: '服务停止中', mineruServiceError: '服务异常', mineruServiceStopped: '服务未运行',
  mineruCancelTask: '取消当前任务', mineruStart: '启动服务', mineruStop: '停止服务', mineruUse: '设为全局默认解析器', mineruApplied: '已设为全局默认；知识库已有的单独配置仍优先生效。',
  mineruExternalCopy: '外部模型将复制到独立安装目录，原目录保持只读；免下载不代表免磁盘占用。',
  mineruPrepare: '准备本地 MinerU', mineruNotNow: '暂不安装', mineruConfirm: '确认安装与下载',
  pythonDetect: '重新检测环境', pythonPath: 'Python 可执行文件路径', pythonVerify: '验证并记住', pythonChoose: '选择已检测到的解释器', pythonEligible: '可用于尝试部署', pythonMissing: '没有发现可用环境。可填写 Python 可执行文件路径后验证。', pythonLimited: '检测到的环境较多；未显示的环境可手动指定。', pythonHint: '检测不会安装软件。需稳定版 64 位 CPython 3.10–3.14，并包含 venv 和 ensurepip。通过检测不代表 MinerU 依赖或解析已验证。', pythonStages: '部署验证进度', pythonRemembered: '已记住的路径', pythonRefreshHint: '路径已从浏览器设置恢复。部署前请重新检测，确认解释器仍可用。', pythonManualHint: '例如 Windows：C:\\Python313\\python.exe；macOS/Linux：/usr/bin/python3。', pythonOtherDetected: '其他检测到的环境', pythonDetectedDetails: '已检测到的 Python 详情', pythonSource: '发现来源', pythonVersion: '版本', pythonArchitecture: '架构', pythonStepInterpreter: '解释器', pythonStepEnvironment: '隔离环境', pythonStepDependencies: '依赖', pythonStepInference: '真实解析', pythonReasonProbe: '无法启动或读取解释器信息', pythonReasonVersion: '需使用 Python 3.10–3.14', pythonReasonImplementation: '仅支持 CPython', pythonReasonArchitecture: '需 64 位 Python', pythonReasonPrerelease: '需使用正式稳定版', pythonReasonThreaded: '暂不支持自由线程构建', pythonReasonVenv: '缺少 venv 模块', pythonReasonPip: '缺少 ensurepip 模块',
  mineruManagedPreview: '实验性托管部署目前仅支持 Basic / ONNX，使用选定的 Python 创建独立环境，不修改原有环境。跨平台验证尚未完成。Standard 和 Advanced 请使用外部服务。',
  mineruConfirmPreparation: '将在所选目录创建独立 Python 环境，使用下列下载源安装 MinerU 及依赖、补齐所需模型，并用公开测试 PDF 自检。请确认接受上游软件与模型各自的许可证。现有解析配置不会自动切换。',
  mineruDeployDescription: '可选独立部署，不复用向量或重排模型，也不改变现有云 API 配置。Basic 使用 ONNX 解析模型。',
  mineruDeployRoot: '独立安装目录', mineruDeployExisting: '已有 MinerU 模型目录（可选，只读核验）', mineruDeployBrowse: '选择目录',
  mineruDeployCheck: '检查路径与容量', mineruDeployChecking: '正在核验文件，请稍候…',
  mineruDeployTotal: '模型总大小', mineruDeployReuse: '已核验可复用', mineruDeployRemaining: '需下载模型',
  mineruDeployUnknownRuntime: '以上仅为模型容量。Python、运行环境与依赖占用尚未确定，不包含在此数值中。',
  mineruDeployIncomplete: '已有模型缺失或摘要不匹配。不会修改该目录，请选择完整模型目录或清空此选项。',
  mineruDeploySpace: '可用空间不足以完成模型下载与暂存。',
  mineruDeployPreflightOnly: '部署准备会在独立目录创建 Python 环境、安装 MinerU 并下载模型。知识库当前使用的解析器不会自动切换。',
  sourcePage: '原文第 {page} 页', sourceBlock: '块', sourceRegion: '块区域（归一化坐标）', sourceAsset: '查看附件', sourceUnavailable: '原文位置未知',
  stageQueued: '排队中', stageChecking: '检查服务', stageUploading: '上传至配置服务', stageParsing: '解析中',
  stageDownloading: '下载解析结果', stageNormalizing: '整理结构证据', stageIndexing: '建立索引', stageCompleted: '处理完成', stageFailed: '处理失败', stageCanceled: '已取消',
  nav: '知识库',
  newBase: '新建知识库',
  baseName: '名称',
  baseDescription: '描述',
  create: '创建',
  cancel: '取消',
  save: '保存',
  delete: '删除',
  rename: '重命名',
  renameDoc: '重命名文档',
  confirmDeleteBase: '删除后将无法恢复该知识库。',
  documents: '文档',
  addText: '添加文本',
  textTitlePlaceholder: '为这篇笔记取个名字',
  textContentPlaceholder: '在此输入笔记内容…',
  textContentLabel: '内容',
  addTextButton: '添加',
  addDocument: '添加数据源',
  tabText: '笔记',
  tabFile: '文件',
  tabUrl: '链接',
  uploadAll: '上传全部',
  queuedFiles: '个文件待上传',
  processing: '处理中…',
  searchBases: '搜索知识库…',
  clearBaseFilter: '清除知识库筛选',
  searchDirectory: '筛选当前目录的标题、文件名或网址',
  directorySearchPlaceholder: '搜索当前目录',
  directoryMatches: '{count} 项',
  baseStatistics: '知识库统计',
  noMatchingDocuments: '当前目录中没有匹配的资料',
  clearDirectoryFilter: '清除资料筛选',
  pageNavigation: '分页浏览',
  pageFirst: '第一页',
  pagePrevious: '上一页',
  pageNext: '下一页',
  pageLast: '最后一页',
  pageJump: '输入页码后按回车跳转',
  chunkPageChanged: '分块已变化或服务不支持分页，请返回后重新打开文档。',
  rowActions: '更多操作',
  noDocsHint: '粘贴文本、上传文件或导入网页，开始积累知识',
  baseSettings: '知识库设置',
  editBase: '编辑知识库',
  confirmDeleteDoc: '删除该文档及其全部分块？',
  uploaded: '已导入',
  importFailed: '导入失败',
  tooManyFiles: '单次最多选择 {count} 个文件，请分批导入',
  listEndReached: '已到底',
  unsupportedFilesSkipped: '已跳过 {count} 个不支持的文件',
  resolvingConflict: '处理中…',
  fileTooLarge: '「{name}」超过 22MB，无法上传（上传接口上限约 24MB），已跳过',
  noSupportedFiles: '所选内容中没有支持的文件（隐藏文件与不支持的格式已跳过）',
  skippedFiles: '已跳过 {count} 个不支持的文件',
  bulkReindexSkipped: '跳过处理中 {count}',
  bulkReindexNone: '所选文档都还在处理中，稍后再试',
  dragToUpload: '松开上传文件',
  pdfTooLarge: '文件超过 100 MB，无法内嵌预览。可下载原文件查看。',
  pdfDownload: '下载原文件',
  pdfPreviewFailed: 'PDF 预览加载失败',
  ocrTitle: '本地 OCR（扫描件识别）',
  ocrDesc: '下载 PaddleOCR 模型（约 25MB，完整中文识别）后，扫描版 PDF（无文本层）自动识别出文字并进索引',
  ocrDownload: '下载 OCR 模型',
  ocrRemove: '删除 OCR 模型',
  processorBuiltinDesc: '内置处理器：本地解析全部支持格式；扫描件 PDF 在下载 OCR 模型后自动识别（设置 → 本地模型）',
  processorMineruDesc: 'PDF 会上传到配置的 MinerU 云服务，失败可回退本地解析并记录警告。在 mineru.net 获取 API Key。',
  perBaseHint: '留空则使用全局设置',
  scopeBase: '当前知识库',
  scopeGlobal: '全局默认',
  scopeBaseHint: '这里保存当前知识库的覆盖项，只有与全局默认不同的字段才会写入；未覆盖的字段继续跟随全局默认。召回测试使用当前知识库的配置。',
  scopeGlobalHint: '全局默认用于未覆盖的知识库设置，以及不传 baseId 的对话检索。单库覆盖项优先。已有嵌入模型的非空库须通过「重建知识库」切换模型；纯关键词库启用模型后会在后台回填向量。',
  effectiveConfig: '当前生效',
  uploadFile: '上传文件',
  uploadButton: '点击选择文件或拖拽到此处',
  dragHint: '支持 PDF, DOCX, MD, XLSX, TXT, CSV',
  importUrl: '从链接导入',
  urlPlaceholder: 'https://example.com',
  urlDesc: '网页或 Markdown 原文链接',
  urlHelp: '支持 HTML 和 UTF-8 Markdown，每个链接最多 8 MiB',
  importUrlButton: '导入',
  reindex: '重建索引',
  reindexButton: '重新索引',
  reindexDone: '已重建',
  refreshUrl: '刷新快照',
  urlRefreshed: '已刷新',
  urlUnchanged: '页面无变化',
  chunks: '分块',
  preview: '预览',
  rawText: '原文',
  close: '关闭',
  search: '检索测试',
  searchPlaceholder: '输入问题或关键词',
  searchButton: '检索',
  searchMode: '检索方式',
  vectorIndex: '向量索引',
  vectorIndexHint: '全局生效。内存缓存适合反复查询大库，首次搜索较慢，最多使用 256 MiB，空闲约一分钟后释放。INT8 在后台建立额外的磁盘索引。两者都用原向量复算，必要时完整扫描。离开 INT8 模式会清理其磁盘索引，保留原向量。',
  vectorCompact: '精确检索与紧凑内存缓存',
  vectorExact: '精确扫描',
  vectorInt8: 'INT8 筛选与原向量复算',
  vectorMixed: '部分查询使用精确扫描',
  vectorRescored: '复算 {count} 条向量',
  vectorForceExact: '本次强制精确扫描',
  modeAuto: '自动',
  modeHybrid: '混合（BM25 + 向量）',
  modeVector: '向量',
  modeLexical: '关键词',
  searchModeHint: '自动会按索引和嵌入配置选择可用通道；向量需要嵌入模型和向量索引；关键词只走 BM25。',
  threshold: '相似度阈值',
  settings: '设置',
  advancedSettings: '高级设置',
  embeddingProvider: '嵌入模型',
  providerOpenAI: 'OpenAI 兼容接口',
  providerOllama: 'Ollama（本地）',
  providerNone: '不使用',
  embeddingBaseUrl: '接口地址',
  embeddingModel: '模型',
  embeddingApiKey: 'API Key（可选）',
  chunkSize: '分段大小',
  chunkOverlap: '重叠大小',
  topK: 'Top K',
  retrievalTuning: '召回与上下文',
  mmrDiversity: '结果多样性（MMR，0=关）',
  rrfVectorWeight: '向量融合权重',
  rrfVectorWeightHint: '混合检索中向量 lane 的相对权重（0.1–5，1=均衡；语义问题可调大）',
  siblingChunks: '上下文拼接',
  siblingChunksHint: '每个命中结果附带相邻分块的数量（0–3，0=关；让回答获得完整段落上下文）',
  batchSize: 'embedding 批大小',
  embeddingBatchHint: 'CPU 或内存受限时建议设为 1。本地推理每批最多 8 段，内存分配失败时会降批；第三方 OpenAI 兼容服务可能有更低的输入条数上限（如 20–25），超出时会自动减半重试。修改批量无需重建知识库。',
  embeddingEffectiveBatch: '本地每批上限',
  modelRuntimeUnloaded: '模型未驻留内存，首次使用时加载',
  modelRuntimeLoading: '正在加载模型',
  modelRuntimeLoaded: '模型已加载',
  modelRuntimeError: '模型运行失败',
  modelFilesReady: '已下载并验证',
  modelFilesValidating: '正在验证模型',
  modelIdleEconomy: '节省内存（1 分钟）',
  modelIdleWarm: '保温（15 分钟）',
  modelIdleResident: '常驻（持续占用内存）',
  directoryRescan: '重新扫描目录',
  directoryScanProgress: '已扫描条目',
  pdfFormatUnknown: '无法识别 PDF 格式，可下载原文件查看。',
  directoryScanReconnecting: '正在重新连接以查询扫描进度',
  directoryScanUnconfirmed: '未找到本次扫描的完成记录，请查看来源状态后重试',
  directoryBind: '绑定磁盘目录',
  sourceDetails: '来源详情',
  directoryUnboundHint: '当前为上传副本。绑定服务器上的绝对路径后，可同步文件的新增、修改和删除。',
  directorySyncInterval: '自动同步',
  directorySyncManual: '手动',
  directorySyncMinutes: '分钟',
  directoryLastSync: '上次同步',
  stats: '统计',
  statsDocs: '文档',
  statsSourceDocs: '来源项',
  statsStoredDocs: '已解析文档',
  statsSourceDocsTitle: '来源中跟踪的项目（文件夹 + 文件）',
  statsStoredDocsTitle: '实际解析并作为原始副本存储在缓存中的文档',
  statsChunks: '分块',
  statsChars: '字符',
  estimatedSize: '大小',
  estimatedSizeHint: '按文档字符数估算',
  statsTokens: '≈ Token',
  statsDims: '向量维度',
  dimensionProbeFailed: '嵌入模型探测失败',
  dimensionProbing: '探测中…',
  embedded: '已向量化',
  notEmbedded: '未向量化',
  noBases: '暂无知识库',
  noMatchingBases: '没有名称匹配的知识库',
  firstBaseTitle: '创建第一个知识库',
  firstBaseHint: '新建知识库后，导入一份熟悉的资料。用「召回测试」查找原文，再试着在对话中提问。',
  firstUploadHint: '导入完成后，即可用「召回测试」查找关键词，无需配置模型。',
  importTargetChanged: '上传位置已切换。为避免替换其他资料，请回到原来的知识库和文件夹重新选择文件。',
  selectBase: '选择一个知识库',
  noDocuments: '暂无数据源',
  docCount: '个文档',
  chunkCount: '个分块',
  tabDir: '目录',
  tabPath: '路径',
  pathDesc: '输入目录或文件的绝对路径',
  sourcePathEdit: '修改来源路径',
  sourcePathPrompt: '来源路径',
  pathImportPartial: '导入完成：成功 {count}，失败 {errors}',
  dirPlaceholder: '输入本机目录路径，如 D:\\docs\\policy',
  importDirButton: '导入',
  conflictTitle: '存在同名数据源',
  conflictMessage: '有同名数据源与知识库中已存在的项目同名，请选择处理方式。',
  keepAll: '全部保留',
  replace: '替换',
  rerankModel: '重排模型',
  baseRerankEnabled: '允许本知识库使用重排',
  baseRerankEnabledHint: '开启时，模型留空会沿用全局设置。关闭后，本库跳过重排并保留已保存的模型配置。',
  rerankBaseUrl: '重排接口地址',
  rerankApiKey: '重排 API Key（可选）',
  rerankHint: '在列表中选择以 local: 开头的已验证模型，即可在 DSH 主机上重排，无需填写远程地址或密钥。',
  modelLabel: '模型',
  elapsed: '耗时',
  reranked: '已重排',
  recallTest: '召回测试',
  addSource: '添加数据源',
  docProcessing: '文档处理',
  docProcessingHint: '文档预处理将在文档导入时自动执行，选择合适的处理服务商可提升文档解析质量',
  processorBuiltin: '内置解析器（PDF / DOCX / PPTX / XLSX / EPUB / HTML / 文本）',
  smartChunk: '智能分段',
  smartChunkHint: '自动沿 Markdown 结构（标题、代码块、段落）分段，且不从代码块内部切开。关闭后仅按分隔符切分。',
  semanticChunk: '语义分块',
  semanticChunkHint: '对段落做嵌入并合并语义相近的相邻段（需要已配置嵌入模型；关闭则按标题/段落分块）',
  semanticChunkThreshold: '合并阈值',
  semanticChunkThresholdHint: '相邻段落余弦相似度低于该值（默认 0.75）时另起一块；调高 → 块更碎、更聚焦',
  chunkTokenLimit: '分块 Token 上限',
  chunkTokenLimitHint: '超过该 token 数的块会在句号/逗号/空格等边界处继续切分（0 = 不限制）；本地模型建议设为模型上下文窗口以内',
  conflictStrategy: '同名文件策略',
  conflictStrategyHint: '导入文件与库内同名时：重命名（自动加 _1 后缀）/ 替换 / 保留两者',
  conflictRename: '重命名（自动 _1 后缀）',
  conflictReplace: '替换旧文件',
  conflictKeep: '保留两者',
  urlRefreshHours: 'URL 自动刷新（小时）',
  urlRefreshHoursHint: '超过该时长的 URL 文档每小时自动重新抓取并更新索引（0 = 关闭）',
  resumeInterrupted: '重启后自动恢复中断的导入',
  resumeInterruptedHint: '关闭后，重启时中断的导入标记为失败（需手动重建），不再自动重跑嵌入（Cherry Studio 行为）',
  autoRetrieve: '自动检索（用户消息进来时预检索并注入相关背景）',
  injectUsagePrompt: '可用知识库提示',
  injectUsagePromptHint: '每次请求仅提示库名；关闭不影响知识库工具或自动检索',
  autoRetrieveHint: '开启后，模型回答事实性问题时自动使用知识库内容，无需显式提到“知识库”；关闭后仅按需调用（knowledge_search 工具 + 显式请求）',
  autoRetrieveCitation: '自动检索时要求引用来源标签',
  autoRetrieveCitationHint: '关闭后仍会注入参考资料和“不可信内容”边界，只是不再要求模型输出 [source: …] 标签；引用信息仍保留在注入内容里',
  autoRetrieveWeight: '自动检索权重（每库可注入的分块数，0 = 不参与）',
  autoRetrieveWeightHint: '每个库在一次自动检索注入中最多贡献该数量的分块（0–5，默认 3）；权重高可让该库内容占更多上下文，0 则完全排除该库',
  localWorkerIdleTimeoutMs: '本地模型 worker 空闲超时（毫秒，0 = 模型常驻）',
  localWorkerIdleTimeoutMsHint: '空闲达到设定时间后，DSH 会卸载本地嵌入模型以释放内存，下次使用时从缓存重新加载。设为 0 可让模型常驻。',
  imageCaptionHint: '图表描述（可选）：用视觉模型描述 PDF 中的图片/图表，描述文本可被检索',
  imageCaptionOff: '关闭',
  imageCaptionOpenAI: 'OpenAI 兼容视觉模型',
  imageCaptionOllama: 'Ollama 本地视觉模型',
  cacheDirTitle: '本地模型缓存目录',
  cacheDirHint: '嵌入、重排、分词器和 OCR 文件保存在这里，支持 ~ 和 DSH_HOME。「保存」只切换目录。要移动已有文件，请点「迁移模型到此处」。',
  cacheDirBrowse: '选择文件夹',
  cacheDirMigrate: '迁移模型到此处',
  cacheDirOpen: '打开目录',
  cacheDirSaved: '已保存缓存目录（仅切换配置，文件未移动；如需移动已有模型请点「迁移模型到此处」）',
  cacheDirMigrateNone: '没有可迁移的模型目录（源与目标相同，或目标目录已存在同名条目）',
  ollamaTitle: 'Ollama（可选）',
  ollamaDesc: '已有 Ollama 服务时，可连接并管理嵌入和视觉模型。展开后会查询服务上的模型列表。',
  ollamaInstalledTitle: '已安装模型（点击名称填入输入框）',
  ollamaNeedInstall: '（提示：若持续连接失败，请确认已安装并启动 Ollama，或检查上方地址）',
  ollamaRefresh: '刷新已装模型',
  ollamaPull: '下载模型',
  ollamaRecommended: '推荐模型（点击填入，再点下载）',
  ollamaEmbeddingHint: '嵌入模型 — 知识库设置「嵌入提供方」选 Ollama 后填入',
  ollamaVisionHint: '视觉模型 — 知识库设置「图表描述」选 Ollama 后填入',
  ollamaDelete: '移除该模型（Ollama 正在运行该模型时会失败）',
  ollamaConfirmDelete: '确认移除？',
  chunkSeparator: '分隔符',
  chunkSeparatorHint: '切分文本所用的分隔符（转义形式）。开启智能分段时作为额外切分点；关闭后仅按此分隔符切分。',
  reset: '恢复默认',
  viewSource: '预览原文',
  viewChunks: '查看 Chunks',
  more: '更多',
  chunkChangeWarning: '分块设置的修改只针对新添加的内容有效',
  topKHint: '每次召回返回的最大文档片段数，越大覆盖越多但消耗更多上下文。',
  thresholdHint: '用于过滤低相关结果的相似度阈值：向量检索按余弦相似度过滤，开启重排后按重排分数过滤；数值越高越严格。',
  providerLocal: '本地模型（Hugging Face）',
  localModelHint: '请先在「设置 → 本地模型」下载并验证嵌入模型。验证后可在 DSH 主机上离线运行，无需 Ollama 或 API 密钥。',
  noLocalModelsReady: '暂无可用的嵌入模型，请到「设置 → 本地模型」下载并验证',
  noOllamaModels: '暂无已安装的 Ollama 模型，请在「设置 → 本地模型」拉取',
  selectModelPlaceholder: '请选择模型',
  ollamaUnreachable: '无法连接 Ollama（检查地址或是否已启动）',
  embeddingSwitchWarning: '切换嵌入模型需要重新生成向量。请重建副本，原知识库和已有向量会保留。',
  staleModelSuffix: '（未安装）',
  localModelStatusLabel: '本地嵌入模型',
  goToSettings: '去设置',
  loadingModelSettings: '正在打开本地模型设置…',
  failedModelSettings: '本地模型设置未能加载。',
  localModelDownloadingTitle: '本地嵌入模型下载中',
  localModelNotReadyTitle: '本地嵌入模型未就绪',
  localModelNotReadyHint: '未就绪前导入的内容只能关键词检索，无法向量化。请下载或检查本地模型。',
  localModelErrorTitle: '本地嵌入模型加载失败',
  openFolder: '打开',
  conflictDialogTitle: '同名文件',
  conflictDialogMessage: '有 {count} 个文件与知识库中已有文件同名，如何处理？',
  conflictKeepAll: '全部重命名（保留两者）',
  conflictReplaceAll: '替换现有',
  conflictSkipped: '个同名文件已跳过（保留现有）',
  localModelReady: '本地模型就绪',
  localModelDownloading: '模型下载中',
  localModelError: '模型加载失败',
  localModelsNav: '本地模型',
  localModelsTitle: '本地模型',
  localModelsDesc: '直接从 Hugging Face 或已配置的镜像下载，无需安装 Ollama。验证通过后，可在知识库设置中选用嵌入或重排模型，也可以在这里离线试用分词器。',
  localModelDownload: '下载',
  localModelRetry: '重试',
  localModelRemove: '删除',
  localModelConfirmRemove: '删除 {id} 的本地{task}文件？',
  localModelAdded: '已添加 {id}，请在下方查看验证状态。',
  localModelCancel: '取消',
  customModelTitle: '从 Hugging Face 添加模型',
  customModelTask: '模型用途',
  customModelRepoId: 'Hugging Face 仓库 ID',
  customEmbeddingHint: '选择兼容 Transformers.js 的 q8 ONNX 嵌入模型。系统按模型系列自动选择池化方式，未识别的模型使用均值池化。',
  customRerankHint: '选择兼容 Transformers.js 的 q8 ONNX 序列分类模型。每个查询与段落的组合需输出一个分数（单 logit）。',
  customTokenizerHint: '仅下载 tokenizer.json 和 tokenizer_config.json，无需模型权重。分词器单独保存，可与同仓库的嵌入模型共存。',
  customModelAccept: '我信任此仓库，并同意下载后在本地检查兼容性。自定义模型支持仍处于实验阶段。',
  customModelAdd: '下载并验证',
  modelEmbedding: '嵌入模型',
  modelReranking: '重排模型',
  modelTokenizer: '分词器',
  modelDimensions: '{n} 维',
  modelPooling: '{pooling} 池化',
  tokenizerText: '输入要分词的文本',
  tokenizerPreview: '预览分词',
  tokenizerPreviewing: '正在分词…',
  tokenizerCount: '共 {count} 个 token',
  tokenizerTruncated: '仅显示前 {count} 个',
  tokenizerPreviewHint: '点击预览时由 DSH 主机处理，不添加特殊 token。最多输入 8192 个 UTF-16 代码单元。',
  localModelSettings: '下载源、缓存和内存设置',
  localModelRefresh: '刷新本地模型',
  localModelLoading: '正在读取本地模型…',
  modelRevalidate: '重新验证',
  modelLastValidated: '最近验证于 {time}',
  modelRevision: '仓库提交',
  ollamaOpen: '连接 Ollama',
  ollamaClose: '收起 Ollama',
  hfMirrorSaved: '已保存下载源，后续下载将使用新设置。',
  tokenizerPath: '分词器目录',
  tokenizerPathHint: '如需让知识工具按此分词器计数，请确认仓库可信且与目标模型匹配。将 DSH_KNOWLEDGE_TOKENIZER_DIR 设为此路径，重启 DSH 后生效。',
  officialSupport: '官方支持',
  experimentalSupport: '实验性',
  localRerankTimeoutMs: '本地重排超时（毫秒）',
  localRerankTimeoutHint: '包含排队等待；超时后保留原始检索顺序，并自动隔离卡住的重排进程。',
  hfMirror: 'Hugging Face 镜像站',
  hfMirrorHint: '保存后用于后续下载。请填写可信的 HTTPS 镜像地址，本机回环地址也可用 HTTP。留空使用 HF_ENDPOINT 或 Hugging Face 官方源。',
  hfMirrorSave: '保存',
  newGroup: '新建分组',
  groupName: '分组名称',
  renameGroup: '重命名分组',
  ungrouped: '默认',
  recallHistory: '搜索历史',
  recallEmptyTitle: '输入查询语句开始检索测试',
  recallEmptyDesc: '结果将展示匹配的文档片段和分数',
  recallSearching: '正在检索...',
  recallResultsSuffix: '个结果',
  recallTopScore: '最高',
  recallRelevance: '相关度',
  recallGroupByDocument: '按文档分组',
  recallSemantic: '自适应混合排序与语义定位',
  recallAdaptiveFusion: '自适应融合',
  recallGraphFusion: '来源图排序',
  recallRequireEvidence: '证据不足时不展示结果',
  recallInsufficient: '当前候选证据不足，可取消筛选后查看原始命中。',
  recallEvidenceUnavailable: '检索失败，暂时无法判断是否有证据。',
  recallMultiHop: '追踪文中引用',
  recallLinked: '引用追踪',
  recallGroupByDocumentHint: '每篇文档只返回排名最高的片段',
  recallSimilarity: '相似度',
  recallNoMatches: '没有找到匹配的片段',
  recallNoMatchesHint: '试试资料中出现的关键词，或检查文档是否已完成索引、检索阈值是否过高。',
  recallCopyFailed: '无法写入剪贴板。请检查权限或展开片段手动复制。',
  recallUnavailable: '检索不可用',
  recallFallback: '已请求{requested}检索，本次使用{actual}检索。',
  recallRerankFailed: '重排服务不可用，已保留原始排序。',
  recallCopy: '复制引用',
  recallExpand: '展开片段',
  recallCollapse: '收起片段',
  recallHistoryClear: '清空',
  recallHistoryRemove: '删除历史',
  backToParent: '返回上级',
  back: '返回',
  ready: '就绪',
  updatedAtText: '更新于',
  updatedAtColumn: '更新时间',
  moveToGroup: '移动到',
  confirmDeleteGroup: '删除后，该分组下的知识库将移至默认分组。',
  selected: '已选',
  bulkReindex: '重新索引',
  bulkDelete: '删除',
  type: '类型',
  status: '状态',
  selectAll: '全选当前页显示的资料',
  selectionChanged: '选择的资料已更改，未执行删除。请重新核对。',
  noResults: '无结果',
  embeddingFailed: '嵌入失败',
  confirmBulkDelete: '删除选中的 {count} 份文档及其全部分块？此操作不可撤销。',
  confirmCascadeDeleteTitle: '确认级联删除',
  confirmCascadeDelete: '该目录包含子项，删除会连同整棵子树一并移除。以下内容将被永久删除：',
  confirmCascadeBulkDeleteTitle: '确认级联删除',
  confirmCascadeBulkDelete: '选中项中包含非空目录，删除会连同它们的整棵子树一并移除。以下内容将被永久删除：',
  cascadeImpactDirectories: '目录',
  cascadeImpactFiles: '文件',
  cascadeImpactChunks: '分块',
  cascadeImpactSnapshots: '原始快照',
  cascadeDeleteConfirm: '级联删除',
  syncCreated: '新建',
  syncUpdated: '更新',
  syncDeleted: '删除',
  syncUnchanged: '未变化',
  syncFailed: '失败',
  syncNoChanges: '未检测到变化',
  statusPollFailed: '状态刷新失败',
  noLocalModels: '暂无本地模型',
  lexicalOnly: '仅关键词',
  lexicalOnlyHint: '未配置向量化模型，当前仅关键词检索。点右上角「设置」配置嵌入模型可启用语义检索',
  embeddingNotConfigured: '当前使用关键词检索。需要按语义查找时，可在「设置」里选择嵌入模型。',
  rebuildBase: '重建知识库',
  rebuildLocalCopy: '用此本地模型重建副本',
  rebuildHint: '嵌入模型已更改，现有向量与新模型不匹配，请重建知识库以重新生成向量。',
  previewTruncated: '内容过大，仅显示前 {count} 字符。',
  chunksTruncated: '仅加载前 {loaded} 个分块（共 {total} 个）。',
  chunkExpand: '展开此分块',
  chunkCollapse: '收起此分块',
  chunksExpandAll: '全部展开',
  chunksCollapseAll: '全部收起',
  firstUploadTitle: '上传第一个数据源',
  emptyFolder: '该文件夹为空',
  statusProcessing: '嵌入中',
  statusParsing: '解析中',
  statusPending: '等待中',
  errorInterrupted: '导入因程序关闭而中断——请重建以继续',
  errorDimensionMismatch: '嵌入向量维度不匹配（已切换模型？）——请使用「重建知识库」以新模型重建',
  errorParseFailed: '文档解析失败',
  errorEmbeddingProvider: '嵌入服务/模型调用失败',
  statusImporting: '导入中',
  restoreHint: '将用所选模型重新索引文档并新建副本，原知识库保持不变。其他设置沿用原库已保存的配置。',
  restoreKeepModel: '沿用原库配置',
  modelId: '模型 ID',
  baseUrlLabel: 'API 地址',
  apiKeyLabel: 'API Key',
  loadMore: '加载更多',
  kbInvocation: '知识库调用',
  kbOn: '开',
  kbOff: '关',
  kbAll: '全部',
  kbNone: '全不选',
  kbSelectedCount: '已选 {count} 个库',
  kbScopeHint: '选择允许对话调用的知识库',
  dragResize: '拖动调整宽度',
  loadMoreChunks: '加载更多分块',
  timeJustNow: '刚刚',
  timeMinutes: '{n} 分钟前',
  timeHours: '{n} 小时前',
  timeDays: '{n} 天前',
  cacheDirPickUnavailable: '文件夹选择不可用（当前环境无目录选择能力）',
  cacheDirOpenUnavailable: '当前环境不支持打开目录；可手动复制目录路径到文件管理器',
  cacheDirMigrated: '模型缓存已迁移到 {to}（移动条目：{count}）',
  mineruOption: 'MinerU（云 API，文件将上传）',
  mineruHostPlaceholder: 'API Host（默认 https://mineru.net）',
  visionModelPlaceholder: '视觉模型（如 qwen-vl-plus、gpt-4o-mini）',
  captionBaseUrlOllamaPlaceholder: 'Ollama 地址（默认 http://127.0.0.1:11434）',
  captionBaseUrlPlaceholder: 'API 地址（留空用嵌入模型地址）',
  citationSource: '（知识库 {id}）',
  error: '出错了',
}

export const en: Record<KnowledgeKey, string> = {
  mineruPreviousReady: 'Preparation did not finish. The previous verified installation is still available.',
  mineruBadDependencies: 'The installed MinerU and DocVortex versions do not match the deployment requirements. Check the Python package index and run preflight again.',
  mineruUnsupportedSchema: 'Unsupported output format. Expected docvortex.middle 2.0 or 2.1. Check the installed MinerU and DocVortex versions and run preflight again.',
  mineruSchemaVersion: 'Received schema version',
  mineruIncompatibleService: 'Check that the local service supports MinerU 4.x V1, the Basic tier, file uploads and ZIP output.',
  mineruNoConnection: 'Could not complete the request to local MinerU. Check the service logs and port usage before retrying.',
  mineruProbeTimeout: 'Parsing the test PDF timed out. Check local service logs and available resources before retrying.',
  mineruProbeFailed: 'MinerU could not parse the test PDF correctly. Check the model files and local service logs.',
  mineruBadProbeResult: 'The test PDF output failed validation. Check the local service version and output format.',
  mineruStartTimeout: 'The local MinerU service took too long to start. Check port usage and the service logs.',
  mineruPrepFailed: 'Preparation failed. Verified models and partial downloads were retained. Run preflight before retrying.',
  mineruPrepCanceled: 'Operation canceled. Verified models and partial downloads were retained.',
  readerLiteral: 'Quoted in the reply', readerLiteralHint: 'The words match a retrieved passage exactly. Check the claim in context.', readerOthers: 'Other retrieved passages',
  readerScope: 'Reading scope', readerPassage: 'Retrieved passage', readerQuoteNumber: 'Quote {n}',
  readerCopyPassage: 'Copy highlighted text', readerCopied: 'Copied', readerCopyError: 'Select the text and copy it manually.',
  readerJumpPage: 'Enter a page number and press Enter to go', readerRaw: 'Source',
  readerTabs: 'Documents in this turn', readerCloseTab: 'Close {title}', readerAsk: 'Ask about selection',
  readerFull: 'Full text', readerFind: 'Find in document', readerEarlierText: 'Load previous text', readerLaterText: 'Load next text', readerEnd: 'End',
  readerUnplaced: 'No unique location found. Showing the start.', readerRebuilt: 'Rebuilt from indexed passages. Some text may overlap.',
  readerNoLayer: 'No selectable text on this page. Try the extracted full text.', readerPrevMatch: 'Previous match', readerNextMatch: 'Next match',
  readerNoResults: 'No matches', readerToAnswer: 'Locate source in answer',
  readerDraftError: 'Cannot add to the current draft. Copy the selection instead.', readerDraftDone: 'Added to conversation draft',
  readerFootnotes: 'Footnotes', readerExact: 'Original excerpt', readerCopy: 'Copy', readerSelectionLong: 'Select up to 4096 characters.',
  retrievedPassages: 'Retrieved this turn', openPassage: 'View {title}, chunk {n}', morePassages: '{n} more',
  readerSetPosition: 'Source {n} of {count}', readerEarlier: 'Previous result this turn', readerLater: 'Next result this turn',
  readerDocument: 'Document {n}', readerJump: 'Switch source',
  fewerPassages: 'Show less', backToReply: 'Back to reply', readerTitle: 'Knowledge sources', readerUntitled: 'Untitled',
  readerHint: 'Results may include counterexamples or older versions. Check the source before relying on a claim.',
  readerExcerpt: 'Excerpt', readerPdf: 'Original PDF', readerChunk: 'Chunk {n}', readerPartial: 'Only part of this file was parsed.',
  readerMissing: 'This source may have been removed or is outside the enabled selection.',
  readerStale: 'The original file or index has changed. Run the search again to check the current version.',
  readerLimit: 'This file exceeds 24 MiB. The excerpt remains available.', readerBusy: 'Another page is rendering. Try again shortly.',
  readerFailed: 'Unable to read this source right now.', readerLoading: 'Reading source…', readerRetry: 'Retry',
  readerPart: 'Part {n}', readerNoPage: 'No unique match on this page. Browse the pages to check.', readerText: 'The excerpt text was located on this page.',
  readerHeading: 'Matched one complete title line, ignoring the leading ## in the index.',
  readerFindPart: 'Find a paragraph in the PDF', readerFindingPart: 'Search limited to paragraph {n} of this excerpt.',
  readerRecordedPages: 'Pages recorded for this excerpt ({count})', readerBackToQuote: 'Return to quote', readerBackToPassage: 'Return to passage',
  readerBlock: 'The outline shows a recorded block, which may include other text.', readerPageOnly: 'Only the page number was recorded.',
  readerPrev: 'Previous page', readerNext: 'Next page', readerZoom: 'Zoom in', readerFit: 'Fit width', readerPages: 'Page {n} of {count}',
  readerContext: 'Highlight shows retrieved text. Muted text is nearby context.', readerBound: 'Showing up to {n} retrieved passages.',
  mineruLocalOption: 'MinerU (local / self-hosted V1)',
  mineruLocalDesc: 'Files are sent only to this self-hosted address. Install the service separately; this plugin does not download models or switch to cloud automatically. Parsing powered by MinerU.',
  mineruLocalUrl: 'Service URL', mineruLocalKey: 'Service key (optional)', mineruTier: 'Parsing tier',
  mineruFlash: 'Flash · native documents / preview', mineruBasic: 'Basic · CPU OCR, tables and formulas',
  mineruStandard: 'Standard · small models + VLM', mineruAdvanced: 'Advanced · more inference compute',
  processorCheck: 'Test saved configuration', processorChecking: 'Connecting…',
  processorCheckSaved: 'Save processor changes before testing. This checks capabilities without uploading a file.',
  processorCheckSuccess: 'Connected', processingTimeout: 'Document processing timeout (ms)',
  structuredChunking: 'Structure-aware chunking', structuredChunkingHint: 'Preserve tables, formulas and captions in structured documents; ordinary text keeps its existing chunking behavior.',
  processingInfo: 'Parsing provenance', processingComplete: 'Complete', processingPartial: 'Partially parsed', processingUnknown: 'Completeness unknown',
  processingReused: 'Existing evidence reused', reparseDocument: 'Reparse source', rechunkDocument: 'Rechunk saved parsing result',
  evidence: 'Structured evidence', evidenceEmpty: 'No structured evidence is available for this document.', evidenceNext: 'Continue reading',
  evidenceBack: 'Previous excerpt', evidenceRetry: 'Reload',
  mineruDeployTitle: 'MinerU local parsing · Deployment preflight',
  mineruDevice: 'Parsing device', mineruDeviceAuto: 'Automatic', mineruDeviceCpu: 'CPU only',
  mineruAutoHint: 'Try CUDA on a compatible NVIDIA GPU with enough free memory. Use the CPU if CUDA is unavailable.',
  mineruCpuHint: 'Parse on the CPU and skip the GPU runtime download.',
  mineruDeviceApply: 'Run preflight and prepare again to apply changes. Starting the service uses the saved setting.',
  mineruGpuPlan: 'Automatic. Setup will try to download the optional onnxruntime-gpu {version} package. Drivers, CUDA and cuDNN are not installed by setup. Initial compilation may take tens of seconds. Low memory or an unavailable GPU at startup selects the CPU.',
  mineruCpuPlan: 'Automatic. This environment does not meet the GPU setup requirements, so this installation will use the CPU.',
  mineruLegacyDevice: 'The service did not report a device preference. Setup will use its existing behavior.',
  mineruDeviceMismatch: 'The service did not confirm the selected device. Check the plugin version, update and run preflight again.',
  mineruRunningDevice: 'Current device', mineruLastDevice: 'Last device used', mineruCuda: 'GPU (CUDA, some operations use the CPU)',
  mineruNoGpu: 'No compatible NVIDIA GPU detected.',
  mineruLowMemory: 'Less than 2,048 MiB of GPU memory is free. Free some memory and restart the managed service to try the GPU again.',
  mineruRuntimeUnavailable: 'GPU runtime unavailable. Check the Python package index and CUDA dependencies.',
  mineruCudaFailed: 'CUDA failed. Check the NVIDIA driver, CUDA, cuDNN and write access to cuda-cache in the deployment folder.',
  mineruDownloadSource: 'Model download source',
  mineruPythonSource: 'Python package index', mineruPythonSourceHint: 'Used only by the isolated MinerU environment. Defaults to official PyPI. Save and rerun preflight after changing it.', mineruSaveSource: 'Save package source',
  mineruCurrentInstall: 'Currently verified installation',
  mineruPhaseAbsent: 'Not deployed', mineruPhaseEnvironment: 'Preparing isolated environment', mineruPhaseProbe: 'Parsing test PDF', mineruPhaseReady: 'Parse self-test passed', mineruPhaseInterrupted: 'Previous task interrupted; run preflight',
  mineruServiceRunning: 'Service running', mineruServiceStarting: 'Service starting', mineruServiceStopping: 'Service stopping', mineruServiceError: 'Service error', mineruServiceStopped: 'Service stopped',
  mineruCancelTask: 'Cancel task', mineruStart: 'Start service', mineruStop: 'Stop service', mineruUse: 'Use as global default parser', mineruApplied: 'Global default updated. Existing per-base overrides still take precedence.',
  mineruExternalCopy: 'External models are copied into managed storage; the source stays read-only. Reusing downloads still requires disk space for the copy.',
  mineruPrepare: 'Prepare local MinerU', mineruNotNow: 'Not now', mineruConfirm: 'Confirm installation and download',
  pythonDetect: 'Rescan environments', pythonPath: 'Python executable path', pythonVerify: 'Verify and remember', pythonChoose: 'Choose a detected interpreter', pythonEligible: 'Eligible to attempt setup', pythonMissing: 'No eligible environment found. Enter a Python executable path and verify it.', pythonLimited: 'Discovery reached its limit. Specify other environments manually.', pythonHint: 'Detection does not install software. Requires stable 64-bit CPython 3.10–3.14 with venv and ensurepip. Eligibility does not verify MinerU dependencies or parsing.', pythonStages: 'Deployment validation', pythonRemembered: 'Remembered path', pythonRefreshHint: 'Restored from browser settings. Rescan before deployment to confirm the interpreter is still available.', pythonManualHint: 'For example: C:\\Python313\\python.exe or /usr/bin/python3.', pythonOtherDetected: 'Other detected environments', pythonDetectedDetails: 'Detected Python details', pythonSource: 'Source', pythonVersion: 'Version', pythonArchitecture: 'Architecture', pythonStepInterpreter: 'Interpreter', pythonStepEnvironment: 'Isolated environment', pythonStepDependencies: 'Dependencies', pythonStepInference: 'Real parsing', pythonReasonProbe: 'Could not start interpreter or read its details', pythonReasonVersion: 'Python 3.10–3.14 required', pythonReasonImplementation: 'CPython only', pythonReasonArchitecture: '64-bit Python required', pythonReasonPrerelease: 'Stable release required', pythonReasonThreaded: 'Free-threaded builds are not supported', pythonReasonVenv: 'venv module is missing', pythonReasonPip: 'ensurepip module is missing',
  mineruManagedPreview: 'Experimental managed deployment supports Basic / ONNX only. Setup creates an isolated environment using the selected Python and leaves existing environments unchanged. Cross-platform testing is still in progress. Use an external service for Standard or Advanced.',
  mineruConfirmPreparation: 'Setup creates an isolated Python environment in the selected directory, installs MinerU and dependencies from the sources below, downloads missing models and parses a public test PDF. Confirm acceptance of upstream software and model licenses. Existing parser settings will not switch automatically.',
  mineruDeployDescription: 'Optional isolated deployment. Embedding and reranking models are separate, and existing cloud API settings stay unchanged. Basic uses ONNX parsing models.',
  mineruDeployRoot: 'Dedicated installation directory', mineruDeployExisting: 'Existing MinerU model directory (optional, read-only verification)', mineruDeployBrowse: 'Choose directory',
  mineruDeployCheck: 'Check paths and capacity', mineruDeployChecking: 'Verifying files…',
  mineruDeployTotal: 'Total model size', mineruDeployReuse: 'Verified reusable', mineruDeployRemaining: 'Model download remaining',
  mineruDeployUnknownRuntime: 'Model files only. Python, runtime and dependency sizes are not yet known and are not included above.',
  mineruDeployIncomplete: 'Existing model files are missing or do not match their fingerprints. This directory will not be modified; choose a complete model directory or clear this option.',
  mineruDeploySpace: 'Insufficient space for model downloads and staging.',
  mineruDeployPreflightOnly: 'Preparation creates a Python environment in the dedicated directory, installs MinerU, and downloads its models. The parser currently used by your knowledge base will not switch automatically.',
  sourcePage: 'Source page {page}', sourceBlock: 'Block', sourceRegion: 'Block region (normalized coordinates)', sourceAsset: 'View asset', sourceUnavailable: 'Source location unknown',
  stageQueued: 'Queued', stageChecking: 'Checking service', stageUploading: 'Uploading to configured service', stageParsing: 'Parsing',
  stageDownloading: 'Downloading results', stageNormalizing: 'Normalizing evidence', stageIndexing: 'Indexing', stageCompleted: 'Completed', stageFailed: 'Failed', stageCanceled: 'Canceled',
  nav: 'Knowledge',
  newBase: 'New base',
  baseName: 'Name',
  baseDescription: 'Description',
  create: 'Create',
  cancel: 'Cancel',
  save: 'Save',
  delete: 'Delete',
  rename: 'Rename',
  renameDoc: 'Rename document',
  confirmDeleteBase: 'After deletion the knowledge base cannot be restored.',
  documents: 'Documents',
  addText: 'Add text',
  textTitlePlaceholder: 'Name this note',
  textContentPlaceholder: 'Type note content...',
  textContentLabel: 'Content',
  addTextButton: 'Add',
  addDocument: 'Add Data Source',
  tabText: 'Note',
  tabFile: 'Files',
  tabUrl: 'Link',
  uploadAll: 'Upload all',
  queuedFiles: 'files queued',
  processing: 'Processing…',
  searchBases: 'Search bases…',
  clearBaseFilter: 'Clear library filter',
  searchDirectory: 'Filter this folder by title, file name or URL',
  directorySearchPlaceholder: 'Search this folder',
  directoryMatches: 'Matches · {count}',
  baseStatistics: 'Library statistics',
  noMatchingDocuments: 'No matching items in this folder',
  clearDirectoryFilter: 'Clear document filter',
  pageNavigation: 'Page navigation',
  pageFirst: 'First page',
  pagePrevious: 'Previous page',
  pageNext: 'Next page',
  pageLast: 'Last page',
  pageJump: 'Enter a page number and press Enter',
  chunkPageChanged: 'Chunks changed or this server does not support paging. Go back and reopen the document.',
  rowActions: 'More actions',
  noDocsHint: 'Paste text, upload files, or import a URL to get started',
  baseSettings: 'Base settings',
  editBase: 'Edit base',
  confirmDeleteDoc: 'Delete this document and all its chunks?',
  uploaded: 'imported',
  importFailed: 'import failed',
  tooManyFiles: 'At most {count} files per selection; split the import',
  listEndReached: 'End of list',
  unsupportedFilesSkipped: '{count} unsupported file(s) skipped',
  resolvingConflict: 'Resolving…',
  fileTooLarge: '"{name}" exceeds 22MB — cannot upload (the upload API caps at ~24MB); skipped',
  noSupportedFiles: 'No supported files in the selection (hidden files and unsupported formats are skipped)',
  skippedFiles: 'Skipped {count} unsupported files',
  bulkReindexSkipped: 'skipped {count} in progress',
  bulkReindexNone: 'All selected documents are still processing — try again later',
  dragToUpload: 'Drop to upload',
  pdfTooLarge: 'This PDF exceeds the 100 MB preview limit. Download it to view.',
  pdfDownload: 'Download original',
  pdfPreviewFailed: 'Failed to load PDF preview',
  ocrTitle: 'Local OCR (scanned documents)',
  ocrDesc: 'Download the PaddleOCR models (~25MB, full Chinese recognition); scanned PDFs (no text layer) are then OCRed automatically and indexed',
  ocrDownload: 'Download OCR models',
  ocrRemove: 'Remove OCR models',
  processorBuiltinDesc: 'Built-in processor: parses every supported format locally; scanned PDFs are OCRed automatically once the OCR models are downloaded (Settings → Local Models)',
  processorMineruDesc: 'PDFs are uploaded to the configured MinerU cloud service. Failures may fall back to local parsing with a recorded warning. Get an API key at mineru.net.',
  perBaseHint: 'Leave empty to use global settings',
  scopeBase: 'This base',
  scopeGlobal: 'Global defaults',
  scopeBaseHint: 'Only fields that differ from the global defaults are saved for this base; unset fields keep following the global defaults. The recall test always uses this base.',
  scopeGlobalHint: 'Global defaults apply to settings a base has not overridden and searches without baseId. Per-base overrides take precedence. Populated bases with an embedding model must switch models through Rebuild Base; enabling embeddings on lexical-only bases backfills vectors in the background.',
  effectiveConfig: 'Effective now',
  uploadFile: 'Upload file',
  uploadButton: 'Click to select files or drag them here',
  dragHint: 'Supports PDF, DOCX, MD, XLSX, TXT, CSV',
  importUrl: 'Import from URL',
  urlPlaceholder: 'https://example.com',
  urlDesc: 'Webpage or raw Markdown URL',
  urlHelp: 'HTML and UTF-8 Markdown are supported, up to 8 MiB per URL',
  importUrlButton: 'Import',
  reindex: 'Reindex',
  reindexButton: 'Reindex',
  reindexDone: 'reindexed',
  refreshUrl: 'Refresh snapshot',
  urlRefreshed: 'refreshed',
  urlUnchanged: 'page unchanged',
  chunks: 'Chunks',
  preview: 'Preview',
  rawText: 'Raw text',
  close: 'Close',
  search: 'Search test',
  searchPlaceholder: 'Enter a question or keywords',
  searchButton: 'Search',
  searchMode: 'Search mode',
  vectorIndex: 'Vector index',
  vectorIndexHint: 'Global. The compact cache speeds up repeated searches after a slower first query. It uses up to 256 MiB and expires after about a minute idle. INT8 builds a separate disk index in the background. Both rescore original vectors and fall back to a full scan when needed. Leaving INT8 clears its derived index.',
  vectorCompact: 'Exact search with compact memory cache',
  vectorExact: 'Exact scan',
  vectorInt8: 'INT8 shortlist with full precision rescoring',
  vectorMixed: 'Some queries used exact scans',
  vectorRescored: '{count} vectors rescored',
  vectorForceExact: 'Force an exact scan for this search',
  modeAuto: 'Auto',
  modeHybrid: 'Hybrid (BM25 + vector)',
  modeVector: 'Vector',
  modeLexical: 'Lexical',
  searchModeHint: 'Auto picks the lanes available for this index; Vector needs an embedding model and a vector index; Lexical uses BM25 only.',
  threshold: 'Similarity Threshold',
  settings: 'Settings',
  advancedSettings: 'Advanced Settings',
  embeddingProvider: 'Embedding Model',
  providerOpenAI: 'OpenAI-compatible',
  providerOllama: 'Ollama (local)',
  providerNone: 'Disabled',
  embeddingBaseUrl: 'Base URL',
  embeddingModel: 'Model',
  embeddingApiKey: 'API key (optional)',
  chunkSize: 'Chunk Size',
  chunkOverlap: 'Overlap Size',
  topK: 'Top K',
  retrievalTuning: 'Retrieval and context',
  mmrDiversity: 'Diversity (MMR, 0=off)',
  rrfVectorWeight: 'Vector fusion weight',
  rrfVectorWeightHint: 'Relative weight of the vector lane in hybrid fusion (0.1–5, 1=balanced; raise for semantic questions)',
  siblingChunks: 'Context stitching',
  siblingChunksHint: 'Neighbouring chunks (±) attached to each hit (0–3, 0=off; gives answers the full paragraph)',
  batchSize: 'Embedding batch size',
  embeddingBatchHint: 'Use 1 for CPU or limited memory. Local inference caps batches at 8 and reduces them on allocation errors; third-party OpenAI-compatible endpoints may accept fewer inputs (e.g. 20–25) and the plugin halves the batch automatically. Changing this does not require rebuilding the base.',
  embeddingEffectiveBatch: 'Local batch limit',
  modelRuntimeUnloaded: 'Not resident in memory; loads on demand',
  modelRuntimeLoading: 'Loading model',
  modelRuntimeLoaded: 'Model loaded',
  modelRuntimeError: 'Model runtime failed',
  modelFilesReady: 'Downloaded and validated',
  modelFilesValidating: 'Validating model',
  modelIdleEconomy: 'Save memory (1 minute)',
  modelIdleWarm: 'Keep warm (15 minutes)',
  modelIdleResident: 'Resident (keeps memory allocated)',
  directoryRescan: 'Rescan directory',
  directoryScanProgress: 'Entries scanned',
  pdfFormatUnknown: 'The PDF format could not be recognized. Download the original file to inspect it.',
  directoryScanReconnecting: 'Reconnecting to check scan progress',
  directoryScanUnconfirmed: 'No completion record for this scan. Check the source before retrying.',
  directoryBind: 'Bind disk directory',
  directoryUnboundHint: 'Uploads are file copies. Bind an absolute server path to sync additions, edits and deletions.',
  sourceDetails: 'Source details',
  directorySyncInterval: 'Auto sync',
  directorySyncManual: 'Manual',
  directorySyncMinutes: 'minutes',
  directoryLastSync: 'Last sync',
  stats: 'Stats',
  statsDocs: 'docs',
  statsSourceDocs: 'source items',
  statsStoredDocs: 'parsed docs',
  statsSourceDocsTitle: 'Items tracked from the source (folders + files)',
  statsStoredDocsTitle: 'Documents actually parsed and stored as raw copies in the cache',
  statsChunks: 'chunks',
  statsChars: 'chars',
  estimatedSize: 'Size',
  estimatedSizeHint: 'Estimated from the character count',
  statsTokens: '~tokens',
  statsDims: 'vector dims',
  dimensionProbeFailed: 'Embedding probe failed',
  dimensionProbing: 'Probing…',
  embedded: 'embedded',
  notEmbedded: 'not embedded',
  noBases: 'No knowledge bases',
  noMatchingBases: 'No matching base names',
  firstBaseTitle: 'Create your first knowledge base',
  firstBaseHint: 'Add a familiar document. Use Recall Test to find a passage, then ask a question in chat.',
  firstUploadHint: 'Once indexed, try a keyword in Recall Test. No model setup is required.',
  importTargetChanged: 'The upload destination changed. Return to the original base and folder to select the files again.',
  selectBase: 'Select a knowledge base',
  noDocuments: 'No data sources',
  docCount: ' docs',
  chunkCount: ' chunks',
  tabDir: 'Directory',
  tabPath: 'Path',
  pathDesc: 'Absolute path to a directory or file',
  sourcePathEdit: 'Edit source path',
  sourcePathPrompt: 'Source path',
  pathImportPartial: 'Import finished: {count} succeeded, {errors} failed',
  dirPlaceholder: 'Enter a local directory path, e.g. D:\\docs\\policy',
  importDirButton: 'Import',
  conflictTitle: 'Same-name source',
  conflictMessage: 'Some sources have the same name as items already in this base. How to proceed?',
  keepAll: 'Keep both',
  replace: 'Replace',
  rerankModel: 'Rerank model',
  baseRerankEnabled: 'Allow reranking for this base',
  baseRerankEnabledHint: 'Leave the model blank to inherit the global setting. Turn this off to skip reranking for this base and keep its saved model settings.',
  rerankBaseUrl: 'Rerank base URL',
  rerankApiKey: 'Rerank API key (optional)',
  rerankHint: 'Choose a verified model starting with local: to rerank on the DSH host. No remote URL or API key is needed.',
  modelLabel: 'Model',
  elapsed: 'latency',
  reranked: 'reranked',
  recallTest: 'Recall Test',
  addSource: 'Add Data Source',
  docProcessing: 'File Processing',
  docProcessingHint: 'Document preprocessing runs automatically during document import. Choosing the right provider can improve document parsing quality.',
  processorBuiltin: 'Built-in parser (PDF / DOCX / PPTX / XLSX / EPUB / HTML / text)',
  smartChunk: 'Smart Chunking',
  smartChunkHint: 'Automatically split along Markdown structure (headings, code blocks, paragraphs) and never split inside a code block. Turn off to split purely by the separator.',
  semanticChunk: 'Semantic chunking',
  semanticChunkHint: 'Embed paragraphs and merge adjacent similar ones (needs an embedding provider; off = heading/paragraph chunking)',
  semanticChunkThreshold: 'Merge threshold',
  semanticChunkThresholdHint: 'Start a new chunk when adjacent segments fall below this cosine (default 0.75); higher = smaller, more focused chunks',
  chunkTokenLimit: 'Chunk token limit',
  chunkTokenLimitHint: 'Chunks above this token count split further at sentence/comma/space boundaries (0 = off); set within your local model\'s context window',
  conflictStrategy: 'Same-name conflict',
  conflictStrategyHint: 'When an imported file matches an existing name: rename (auto _1 suffix) / replace / keep both',
  conflictRename: 'Rename (auto _1 suffix)',
  conflictReplace: 'Replace the old file',
  conflictKeep: 'Keep both',
  urlRefreshHours: 'URL auto-refresh (hours)',
  urlRefreshHoursHint: 'URL documents older than this are re-fetched and re-indexed hourly (0 = off)',
  resumeInterrupted: 'Resume interrupted imports on restart',
  resumeInterruptedHint: 'When off, imports interrupted by a shutdown are marked failed instead of auto re-embedding (Cherry Studio behavior)',
  autoRetrieve: 'Auto-retrieve (pre-search user messages and inject relevant background)',
  injectUsagePrompt: 'Available knowledge-base prompt',
  injectUsagePromptHint: 'Lists base names on each request; turning it off keeps tools and auto-retrieval available',
  autoRetrieveHint: 'When on, the model automatically uses knowledge-base content for factual questions without an explicit "knowledge base" mention; when off, only on-demand calls (knowledge_search tool + explicit requests)',
  autoRetrieveCitation: 'Ask the model to cite auto-retrieve source labels',
  autoRetrieveCitationHint: 'Off keeps the injected evidence and the untrusted-content boundary, but drops the instruction to print [source: …] labels; the labels remain in the injected text',
  autoRetrieveWeight: 'Auto-retrieve weight (chunks this base may contribute, 0 = excluded)',
  autoRetrieveWeightHint: 'A base contributes at most this many chunks per auto-retrieve injection (0–5, default 3); higher lets its content take more context, 0 excludes it entirely',
  localWorkerIdleTimeoutMs: 'Local-model worker idle timeout (ms, 0 = keep models hot)',
  localWorkerIdleTimeoutMsHint: 'DSH unloads the local embedding model after this much idle time to release memory. The next request reloads it from the cache. Set this to 0 to keep the model in memory.',
  imageCaptionHint: 'Image/table captioning (optional): a vision model describes embedded PDF figures so charts become searchable',
  imageCaptionOff: 'Off',
  imageCaptionOpenAI: 'OpenAI-compatible vision model',
  imageCaptionOllama: 'Ollama local vision model',
  cacheDirTitle: 'Local model cache directory',
  cacheDirHint: 'Embedding, reranking, tokenizer and OCR files are stored here. Paths can use ~ and DSH_HOME. Save switches directories. Choose “Migrate models here” to move existing files.',
  cacheDirBrowse: 'Pick folder',
  cacheDirMigrate: 'Migrate models here',
  cacheDirOpen: 'Open folder',
  cacheDirSaved: 'Cache directory saved (config only, files not moved; use "Migrate models here" to move existing models)',
  cacheDirMigrateNone: 'Nothing to migrate (source equals target, or the target already has the same entries)',
  ollamaTitle: 'Ollama (optional)',
  ollamaDesc: 'Connect to an existing Ollama server to manage embedding and vision models. Opening this section requests the model list from that server.',
  ollamaInstalledTitle: 'Installed models (click a name to fill the input)',
  ollamaNeedInstall: '(Tip: if connections keep failing, make sure Ollama is installed and running, or check the address above)',
  ollamaRefresh: 'Refresh installed',
  ollamaPull: 'Pull model',
  ollamaRecommended: 'Recommended models (click to fill, then pull)',
  ollamaEmbeddingHint: 'Embedding model — pick provider Ollama in the base settings and fill this name',
  ollamaVisionHint: 'Vision model — pick Ollama for image captioning in the base settings and fill this name',
  ollamaDelete: 'Delete this model (fails while Ollama is running it)',
  ollamaConfirmDelete: 'Confirm delete?',
  chunkSeparator: 'Separator',
  chunkSeparatorHint: 'Delimiter the text is split on, in escaped form. With smart chunking on it adds a break point; with it off the text is split only by this delimiter.',
  reset: 'Restore Defaults',
  viewSource: 'Preview Source',
  viewChunks: 'View Chunks',
  more: 'More',
  chunkChangeWarning: 'Chunking changes only apply to newly added content',
  topKHint: 'Maximum number of document chunks returned for each retrieval. Higher values cover more content but use more context.',
  thresholdHint: 'Similarity threshold for low-relevance results: vector search filters by cosine similarity and reranked results filter by rerank score; higher is stricter.',
  providerLocal: 'Local model (Hugging Face)',
  localModelHint: 'Download and validate an embedding model in Settings → Local Models. It runs offline on the DSH host without Ollama or an API key.',
  noLocalModelsReady: 'No embedding model is ready. Download and validate one in Settings → Local Models.',
  noOllamaModels: 'No installed Ollama models — pull one in Settings → Local Models',
  selectModelPlaceholder: 'Select a model',
  ollamaUnreachable: 'Cannot reach Ollama (check the address or whether it is running)',
  embeddingSwitchWarning: 'Changing embedding models requires new vectors. Rebuild a copy to keep the original base and its vectors intact.',
  staleModelSuffix: ' (not installed)',
  localModelStatusLabel: 'Local embedding model',
  goToSettings: 'Settings',
  loadingModelSettings: 'Opening local model settings…',
  failedModelSettings: 'Could not open local model settings.',
  localModelDownloadingTitle: 'Downloading the local embedding model',
  localModelNotReadyTitle: 'Local embedding model not ready',
  localModelNotReadyHint: 'Until it is ready, imports are keyword-searchable only. Download or check the local model.',
  localModelErrorTitle: 'Local embedding model failed to load',
  openFolder: 'Open',
  conflictDialogTitle: 'Same-name files',
  conflictDialogMessage: '{count} files share a name with items already in this base. How to proceed?',
  conflictKeepAll: 'Rename all (keep both)',
  conflictReplaceAll: 'Replace existing',
  conflictSkipped: 'same-name file(s) skipped (existing kept)',
  localModelReady: 'Local model ready',
  localModelDownloading: 'Downloading model',
  localModelError: 'Model load failed',
  localModelsNav: 'Local Models',
  localModelsTitle: 'Local Models',
  localModelsDesc: 'Download directly from Hugging Face or your configured mirror without installing Ollama. Once validated, embeddings and rerankers are available in base settings. Try tokenizers offline here.',
  localModelDownload: 'Download',
  localModelRetry: 'Retry',
  localModelRemove: 'Remove',
  localModelConfirmRemove: 'Remove the local {task} files for {id}?',
  localModelAdded: 'Added {id}. Check validation status below.',
  localModelCancel: 'Cancel',
  customModelTitle: 'Add a model from Hugging Face',
  customModelTask: 'Model task',
  customModelRepoId: 'Hugging Face repository ID',
  customEmbeddingHint: 'Use a Transformers.js-compatible q8 ONNX embedding model. Pooling follows the model family and defaults to mean for unknown models.',
  customRerankHint: 'Use a Transformers.js-compatible q8 ONNX sequence classifier that returns a single logit per query and passage pair.',
  customTokenizerHint: 'Download only tokenizer.json and tokenizer_config.json. No weights are needed. The tokenizer is stored separately from embeddings in the same repository.',
  customModelAccept: 'I trust this repository and agree to a local compatibility check after download. Custom model support is experimental.',
  customModelAdd: 'Download and validate',
  modelEmbedding: 'Embedding',
  modelReranking: 'Reranker',
  modelTokenizer: 'Tokenizer',
  modelDimensions: '{n} dimensions',
  modelPooling: '{pooling} pooling',
  tokenizerText: 'Enter text to tokenize',
  tokenizerPreview: 'Preview tokens',
  tokenizerPreviewing: 'Tokenizing…',
  tokenizerCount: 'Total tokens · {count}',
  tokenizerTruncated: 'Showing the first {count}',
  tokenizerPreviewHint: 'The DSH host processes your text when you click Preview. No special tokens are added. Maximum input length is 8,192 UTF-16 code units.',
  localModelSettings: 'Download source, cache and memory settings',
  localModelRefresh: 'Refresh local models',
  localModelLoading: 'Reading local models…',
  modelRevalidate: 'Revalidate',
  modelLastValidated: 'Last validated at {time}',
  modelRevision: 'Repository commit',
  ollamaOpen: 'Connect to Ollama',
  ollamaClose: 'Collapse Ollama',
  hfMirrorSaved: 'Download source saved. New downloads will use this setting.',
  tokenizerPath: 'Tokenizer directory',
  tokenizerPathHint: 'To use this tokenizer for knowledge tool counts, verify that the repository is trusted and matches your target model. Set DSH_KNOWLEDGE_TOKENIZER_DIR to this path and restart DSH.',
  officialSupport: 'Official support',
  experimentalSupport: 'Experimental',
  localRerankTimeoutMs: 'Local rerank timeout (ms)',
  localRerankTimeoutHint: 'Includes queue wait. On timeout, retrieval order is preserved and the stuck rerank process is isolated.',
  hfMirror: 'Hugging Face mirror',
  hfMirrorHint: 'Save a trusted HTTPS mirror for future downloads. HTTP is supported on loopback addresses. Leave blank to use HF_ENDPOINT or the official Hugging Face Hub.',
  hfMirrorSave: 'Save',
  newGroup: 'New group',
  groupName: 'Group name',
  renameGroup: 'Rename group',
  ungrouped: 'Default',
  recallHistory: 'Search History',
  recallEmptyTitle: 'Enter a query to start the recall test',
  recallEmptyDesc: 'Results will show matching document chunks and scores',
  recallSearching: 'Searching...',
  recallResultsSuffix: 'results',
  recallTopScore: 'Top',
  recallRelevance: 'Relevance',
  recallGroupByDocument: 'Group by document',
  recallSemantic: 'Adaptive hybrid ranking and semantic focus',
  recallAdaptiveFusion: 'Adaptive fusion',
  recallGraphFusion: 'Source graph ranking',
  recallRequireEvidence: 'Withhold weak evidence',
  recallInsufficient: 'Insufficient support in these results. Disable screening to inspect raw hits.',
  recallEvidenceUnavailable: 'Retrieval failed. Evidence could not be assessed.',
  recallMultiHop: 'Follow references',
  recallLinked: 'Linked source',
  recallGroupByDocumentHint: 'Show only the top passage from each document',
  recallSimilarity: 'Similarity',
  recallNoMatches: 'No matching passages',
  recallNoMatchesHint: 'Try a keyword from the source. Check that indexing is complete and the threshold is low enough.',
  recallCopyFailed: 'Clipboard access failed. Check permissions or expand the passage to copy it manually.',
  recallUnavailable: 'Search unavailable',
  recallFallback: 'Requested {requested} search. This search used {actual}.',
  recallRerankFailed: 'Reranking unavailable. Results keep their original order.',
  recallCopy: 'Copy citation',
  recallExpand: 'Expand',
  recallCollapse: 'Collapse',
  recallHistoryClear: 'Clear',
  recallHistoryRemove: 'Remove',
  backToParent: 'Back to parent',
  back: 'Back',
  ready: 'Ready',
  updatedAtText: 'Updated',
  updatedAtColumn: 'Updated at',
  moveToGroup: 'Move to',
  confirmDeleteGroup: 'After deletion, bases in this group will move to the default group.',
  selected: 'Selected',
  bulkReindex: 'Reindex',
  bulkDelete: 'Delete',
  type: 'Type',
  status: 'Status',
  selectAll: 'Select all items on this page',
  selectionChanged: 'The selection changed. No items were deleted. Review the selection and try again.',
  noResults: 'No results',
  embeddingFailed: 'Embedding failed',
  confirmBulkDelete: 'Delete the selected {count} documents and all their chunks? This cannot be undone.',
  confirmCascadeDeleteTitle: 'Confirm cascading delete',
  confirmCascadeDelete: 'This directory has children, so deleting it removes the whole subtree. The following will be permanently deleted:',
  confirmCascadeBulkDeleteTitle: 'Confirm cascading delete',
  confirmCascadeBulkDelete: 'The selection contains non-empty directories, so deleting it removes their whole subtrees. The following will be permanently deleted:',
  cascadeImpactDirectories: 'Directories',
  cascadeImpactFiles: 'Files',
  cascadeImpactChunks: 'Chunks',
  cascadeImpactSnapshots: 'Raw snapshots',
  cascadeDeleteConfirm: 'Delete subtree',
  syncCreated: 'Created',
  syncUpdated: 'Updated',
  syncDeleted: 'Deleted',
  syncUnchanged: 'Unchanged',
  syncFailed: 'Failed',
  syncNoChanges: 'No changes detected',
  statusPollFailed: 'Status refresh failed',
  noLocalModels: 'No local models yet',
  lexicalOnly: 'Lexical only',
  lexicalOnlyHint: 'No embedding model configured — search is lexical only. Use the Settings button (top right) to configure an embedding model and enable semantic retrieval.',
  embeddingNotConfigured: 'Keyword search is enabled. For semantic search, choose an embedding model in Settings.',
  rebuildBase: 'Rebuild base',
  rebuildLocalCopy: 'Rebuild a copy with this local model',
  rebuildHint: 'The embedding model has changed; existing vectors no longer match. Rebuild the base to regenerate vectors.',
  previewTruncated: 'Content too large; showing the first {count} characters.',
  chunksTruncated: 'Showing the first {loaded} of {total} chunks.',
  chunkExpand: 'Expand chunk',
  chunkCollapse: 'Collapse chunk',
  chunksExpandAll: 'Expand all',
  chunksCollapseAll: 'Collapse all',
  firstUploadTitle: 'Upload your first data source',
  emptyFolder: 'This folder is empty',
  statusProcessing: 'Embedding',
  statusParsing: 'Parsing',
  statusPending: 'Pending',
  errorInterrupted: 'Import was interrupted by a shutdown — reindex to resume',
  errorDimensionMismatch: 'Embedding dimension mismatch (model switched?) — rebuild the base with the new model',
  errorParseFailed: 'Document parse failed',
  errorEmbeddingProvider: 'Embedding provider/model call failed',
  statusImporting: 'Importing',
  restoreHint: 'This creates a copy and reindexes the documents with the selected model. The original base stays intact. Other settings come from its saved configuration.',
  restoreKeepModel: 'Keep the source base config',
  modelId: 'Model ID',
  baseUrlLabel: 'API base URL',
  apiKeyLabel: 'API key',
  loadMore: 'Load more',
  kbInvocation: 'Knowledge base',
  kbOn: 'on',
  kbOff: 'off',
  kbAll: 'All',
  kbNone: 'None',
  kbSelectedCount: '{count} selected',
  kbScopeHint: 'Choose the bases available to chats',
  dragResize: 'Drag to resize',
  loadMoreChunks: 'Load more chunks',
  timeJustNow: 'just now',
  timeMinutes: '{n} min ago',
  timeHours: '{n} h ago',
  timeDays: '{n} d ago',
  cacheDirPickUnavailable: 'Folder picking is unavailable (this environment has no directory picker)',
  cacheDirOpenUnavailable: 'Opening folders is unavailable in this environment; copy the path into your file manager',
  cacheDirMigrated: 'Model cache migrated to {to} ({count} entries moved)',
  mineruOption: 'MinerU (cloud API, uploads files)',
  mineruHostPlaceholder: 'API Host (default https://mineru.net)',
  visionModelPlaceholder: 'Vision model (e.g. qwen-vl-plus, gpt-4o-mini)',
  captionBaseUrlOllamaPlaceholder: 'Ollama URL (default http://127.0.0.1:11434)',
  captionBaseUrlPlaceholder: 'API URL (leave empty to use the embedding model URL)',
  citationSource: ' (KB {id})',
  error: 'Error',
}
