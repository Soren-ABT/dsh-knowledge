/**
 * Dictionary for the knowledge panel (zh / en). Keys are used as
 * `t('nav')` through the locale service's bound translate.
 * @module dsh-knowledge/client/locales
 */

import { citationReasons, MAX_CITATION_PAGE_INDEX } from '../../knowledge/citations.js'

export type KnowledgeKey =
  | keyof typeof citationReasons
  | 'viewerSource'
  | 'viewerOriginal'
  | 'viewerDocument'
  | 'viewerText'
  | 'viewerLogin'
  | 'viewerNotDocument'
  | 'viewerSuperseded'
  | 'viewerChanged'
  | 'viewerLines'
  | 'viewerLine'
  | 'viewerApproximate'
  | 'viewerReturn'
  | 'viewerLoadingText'
  | 'viewerOpenWeb'
  | 'viewerLiveWeb'
  | 'viewerWebFailed'
  | 'viewerSnapshot'
  | 'viewerOpenOriginal'
  | 'viewerReload'
  | 'viewerEmpty'
  | 'viewerMissing'
  | 'viewerMissingPage'
  | 'viewerPage'
  | 'viewerPageOf'
  | 'viewerPageTitle'
  | 'viewerPageTitleFallback'
  | 'viewerLoadingPage'
  | 'viewerFailedPage'
  | 'viewerRetryPage'
  | 'viewerNoDocument'
  | 'viewerInvalidPage'
  | 'viewerLoadingOriginal'
  | 'viewerLocating'
  | 'viewerRetryHighlight'
  | 'viewerRetryOriginal'
  | 'viewerBack'
  | 'viewerOpenFile'
  | 'viewerKnowledgeSource'
  | 'viewerLink'
  | 'researchInput' | 'researchOutput' | 'researchPlan' | 'researchSearch' | 'researchRead' | 'researchVerify' | 'researchReview' | 'researchRetry'
  | 'researchWait' | 'researchMode' | 'researchRunning' | 'researchComplete' | 'researchIncomplete' | 'researchStopped' | 'researchPlanning' | 'researchConfirmation' | 'researchNoCredit' | 'researchCredit' | 'researchConfirm' | 'researchAnswerError'
  | 'viewerSetup' | 'viewerDownloading' | 'viewerSetupIncomplete'
  | 'viewerChooseModel'
  | 'viewerStarting'
  | 'viewerSetupModels'
  | 'viewerSettings'
  | 'viewerPaused'
  | 'viewerSetupFailed'
  | 'pipelineTitle' | 'pipelineEnabled' | 'pipelineRunning' | 'pipelineStopping'
  | 'pipelineStopFailed' | 'pipelinePaused' | 'pipelineResuming'
  | 'pipelineCancelPending' | 'pipelineCancelled' | 'pipelinePausedDetail' | 'pipelineRecovering'
  | 'pipelineRecoveringDocuments'
  | 'pipelineDiscovering' | 'pipelineFiles' | 'pipelineFile'
  | 'pipelineItems' | 'pipelineItem' | 'pipelineDocuments'
  | 'pipelineDocument' | 'pipelineDone' | 'pipelineQueue'
  | 'pipelineSeconds' | 'pipelineMinutes' | 'pipelineHours'
  | 'pipelineDays' | 'pipelineLeft' | 'pipelineSkipped'
  | 'pipelineFailed' | 'pipelineModeChanged' | 'pipelineUntilLogin'
  | 'pipelinePartial' | 'pipelineNotStarted' | 'pipelineWorking'
  | 'pipelineRetryStop' | 'pipelineResume' | 'pipelinePause'
  | 'pipelineNoStatus' | 'pipelineRetryStatus' | 'pipelineNoProgress'
  | 'pipelineRetryProgress' | 'pipelineBlocked' | 'pipelineDraining'
  | 'pipelineRestarting' | 'pipelinePausedHint' | 'pipelineReading'
  | 'pipelineSignIn' | 'pipelineJobs' | 'pipelineJob'
  | 'pipelineSignInHint' | 'pipelineCompleted' | 'pipelineUnavailable'
  | 'pipelineParked' | 'pipelineActive' | 'pipelineReady'
  | 'pipelineWaiting' | 'pipelineAvailable' | 'pipelineScan'
  | 'pipelineImportTree' | 'pipelineImport' | 'pipelineIdle'
  | 'pipelineReindex' | 'pipelineParsing' | 'pipelineProcessing'
  | 'pipelineEmbedding' | 'pipelineVectors' | 'pipelineNow'
  | 'pipelineScanWarning' | 'pipelineReindexWarning' | 'pipelineFailure'
  | 'pipelineFailures' | 'pipelineFirstThree' | 'pipelineIncomplete'
  | 'pipelineRepairable' | 'pipelineRepairOne' | 'pipelineRequiresSync'
  | 'pipelineStarting' | 'pipelineRebuild' | 'pipelinePauseError'
  | 'pipelineResumeError' | 'pipelineRebuildError' | 'pipelineConfirmError'
  | 'pipelineRepairError'
  | 'mineruLocalOption' | 'mineruLocalDesc' | 'mineruLocalUrl' | 'mineruLocalKey'
  | 'mineruTier' | 'mineruFlash' | 'mineruBasic' | 'mineruStandard' | 'mineruAdvanced'
  | 'processorCheck' | 'processorChecking' | 'processorCheckSaved' | 'processorCheckSuccess'
  | 'processingTimeout' | 'importConcurrency' | 'importConcurrencyHint' | 'structuredChunking' | 'structuredChunkingHint'
  | 'processingInfo' | 'processingComplete' | 'processingPartial' | 'processingUnknown' | 'processingReused'
  | 'reparseDocument' | 'rechunkDocument' | 'evidence' | 'evidenceEmpty' | 'evidenceNext'
  | 'pythonDetect' | 'pythonPath' | 'pythonVerify' | 'pythonChoose' | 'pythonEligible' | 'pythonMissing' | 'pythonLimited' | 'pythonHint' | 'pythonStages' | 'pythonRemembered' | 'pythonRefreshHint' | 'pythonManualHint' | 'pythonOtherDetected' | 'pythonDetectedDetails' | 'pythonSource' | 'pythonVersion' | 'pythonArchitecture' | 'pythonStepInterpreter' | 'pythonStepEnvironment' | 'pythonStepDependencies' | 'pythonStepInference' | 'pythonReasonProbe' | 'pythonReasonVersion' | 'pythonReasonImplementation' | 'pythonReasonArchitecture' | 'pythonReasonPrerelease' | 'pythonReasonThreaded' | 'pythonReasonVenv' | 'pythonReasonPip'
  | 'evidenceBack' | 'evidenceRetry' | 'mineruDeployTitle' | 'mineruDeployDescription' | 'mineruDeployRoot' | 'mineruDeployExisting' | 'mineruDeployBrowse' | 'mineruDeployCheck' | 'mineruDeployChecking' | 'mineruDeployTotal' | 'mineruDeployReuse' | 'mineruDeployRemaining' | 'mineruDeployUnknownRuntime' | 'mineruDeployIncomplete' | 'mineruDeploySpace' | 'mineruDeployPreflightOnly' | 'mineruDownloadSource' | 'mineruPythonSource' | 'mineruPythonSourceHint' | 'mineruSaveSource' | 'mineruCurrentInstall'
  | 'mineruPhaseAbsent' | 'mineruPhaseEnvironment' | 'mineruPhaseProbe' | 'mineruPhaseReady' | 'mineruPhaseInterrupted' | 'mineruServiceRunning' | 'mineruServiceStarting' | 'mineruServiceStopping' | 'mineruServiceError' | 'mineruServiceStopped' | 'mineruCancelTask' | 'mineruStart' | 'mineruStop' | 'mineruUse' | 'mineruApplied' | 'mineruExternalCopy' | 'mineruPrepare' | 'mineruManagedPreview' | 'mineruConfirmPreparation' | 'mineruNotNow' | 'mineruConfirm'
  | 'sourcePage' | 'sourceBlock' | 'sourceRegion' | 'sourceAsset' | 'sourceUnavailable'
  | 'stageQueued' | 'stageChecking' | 'stageUploading' | 'stageParsing' | 'stageDownloading'
  | 'stageNormalizing' | 'stageIndexing' | 'stageCompleted' | 'stageFailed' | 'stageCanceled'
  | 'nav'
  | 'panelNeedsRead' | 'authLoading' | 'signIn' | 'signOut' | 'username' | 'password' | 'setAdminPassword'
  | 'adminPasswordHint' | 'setupToken' | 'setupTokenHint'
  | 'signInHintSetup' | 'signInHintLocal' | 'signInHintAd' | 'adSignInHint'
  | 'signInFailed' | 'shared' | 'availableToEveryone' | 'sharedHint'
  | 'sourceKind' | 'sourceInternal' | 'sourceSharePoint' | 'sharePointTarget' | 'sharePointTargetHint'
  | 'sharePointConnection' | 'sharePointConnectionHint' | 'sharePointTenantId' | 'sharePointClientId'
  | 'sharePointClientSecret' | 'sharePointSecretSaved' | 'sharePointBaseUrl' | 'sharePointTokenUrl'
  | 'sharePointSaveScope' | 'sharePointSettingsSaved' | 'syncNow' | 'syncRunning' | 'sharePointNeverSynced'
  | 'sharePointPending' | 'sharePointReplay'
  | 'oneDriveFolder' | 'oneDriveConnect' | 'oneDriveAuthorize' | 'oneDrivePath' | 'oneDrivePreview'
  | 'oneDriveConfirm' | 'oneDriveSync' | 'oneDriveSyncing' | 'oneDriveDisconnect' | 'oneDrivePersonal' | 'oneDriveBusiness'
  | 'oneDriveCreated' | 'oneDriveUpdated' | 'oneDriveUnchanged' | 'oneDriveRemoved' | 'oneDriveSkipped' | 'oneDriveFailed'
  | 'oneDriveWaiting'
  | 'sharePointLastSync' | 'sharePointSyncSummary' | 'sharePointSyncFailed' | 'sharePointSyncPartial' | 'sharePointSyncReturned' | 'sharePointSource'
  | 'sharePointStatus'
  | 'newBase'
  | 'baseName'
  | 'baseDescription'
  | 'create'
  | 'cancel'
  | 'save'
  | 'delete'
  | 'rename'
  | 'renameDoc'
  | 'documentTitle'
  | 'modelQwenDescription'
  | 'modelBgeZhDescription'
  | 'modelBgeEnDescription'
  | 'modelGteDescription'
  | 'modelE5Description'
  | 'modelRerankDescription'
  | 'modelCustomDescription'
  | 'modelNeedsValidation'
  | 'embeddingNeedsValidation'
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
  | 'noDocsHint'
  | 'baseSettings'
  | 'editBase'
  | 'confirmDeleteDoc'
  | 'uploaded'
  | 'uploadAccepted'
  | 'importFailed'
  | 'tooManyFiles'
  | 'listEndReached'
  | 'unsupportedFilesSkipped'
  | 'statusPending' | 'statusInterrupted' | 'noActiveProcessing'
  | 'errorInterrupted'
  | 'errorDimensionMismatch'
  | 'errorParseFailed'
  | 'errorEmbeddingProvider'
  | 'uploadUnconfirmed'
  | 'folderUnconfirmed'
  | 'folderFileUnconfirmed'
  | 'folderRefreshFailed'
  | 'folderPaused'
  | 'continueFolder'
  | 'existingFilesKept'
  | 'uploadPaused'
  | 'fileTooLarge'
  | 'noSupportedFiles'
  | 'emptyFilesSkipped' | 'skippedFiles'
  | 'taskOverlap'
  | 'bulkLimit'
  | 'bulkReindexSkipped'
  | 'bulkReindexRequiresSync'
  | 'bulkReindexNone'
  | 'dragToUpload'
  | 'pdfTooLarge' | 'pdfDownload'
  | 'pdfPreviewFailed'
  | 'ocrTitle'
  | 'ocrDesc'
  | 'ocrDownload'
  | 'ocrRemove'
  | 'ocrInstall'
  | 'ocrRemovePipeline'
  | 'ocrRemovePartial'
  | 'ocrConfirmRemove'
  | 'ocrStateIdle'
  | 'ocrStateDownloading'
  | 'ocrStateVerifying'
  | 'ocrStateInstalling' | 'ocrStateFinalizing'
  | 'ocrStateReady'
  | 'ocrStateDetected'
  | 'ocrStateError'
  | 'ocrLegacyDetectedHint'
  | 'ocrInstallDir'
  | 'ocrInstallUnsupported'
  | 'ocrInstallDirHint'
  | 'processorBuiltinDesc'
  | 'processorMineruDesc'
  | 'perBaseHint'
  | 'scopeBase'
  | 'scopeGlobal'
  | 'inheritApiKey'
  | 'inheritPending'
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
  | 'modeAuto'
  | 'modeHybrid'
  | 'modeVector'
  | 'modeLexical'
  | 'searchModeHint'
  | 'threshold'
  | 'settings'
  | 'usageStatus'
  | 'usageLimit'
  | 'usageActions'
  | 'usageActive'
  | 'usageDisabled'
  | 'usageEnable'
  | 'usageDisable'
  | 'usageSignIns'
  | 'usageSignedIn'
  | 'usageFailed'
  | 'usageService'
  | 'usageReadOnly'
  | 'usageResearch' | 'usageResearchers' | 'usageUnknownResearch' | 'usageResearchHint' | 'usageLastResearch'
  | 'workHistory' | 'workStarted' | 'workSteps' | 'workCredits' | 'workTotal' | 'workOlder' | 'workNewer'
  | 'workComplete' | 'workPartial' | 'workCancelled' | 'workUnavailable'
  | 'workMinutes' | 'workCredit' | 'workToken' | 'workQueue' | 'workBusy' | 'workCalls' | 'workInput' | 'workOutput' | 'workOutcomes' | 'workRate' | 'workHint'
  | 'usage' | 'usageHint' | 'usageUsers' | 'usageSearches' | 'usageTokens' | 'usageStorageGb' | 'usageAvgLatency'
  | 'usageUser' | 'usageLastSeen' | 'usageStorageShare' | 'usageActivityByUser' | 'usageDailySearches'
  | 'usageEmpty' | 'usageLoading' | 'usageLoadFailed' | 'usageNoSearches' | 'usageNoStorage' | 'usageOther' | 'usageQuotaScope'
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
  | 'localEmbeddingCpuReserve'
  | 'localEmbeddingCpuReserveHint'
  | 'localEmbeddingCpuReserveInvalid'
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
  | 'directoryScanRunning'
  | 'directoryScanSynced'
  | 'directoryScanPartial'
  | 'directoryScanProgress'
  | 'pdfFormatUnknown'
  | 'directoryScanReconnecting'
  | 'directoryScanUnconfirmed'
  | 'fileBind'
  | 'directoryBind'
  | 'directoryUnboundHint'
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
  | 'statsTokens'
  | 'statsDims'
  | 'dimensionProbeFailed'
  | 'dimensionProbing'
  | 'embedded'
  | 'notEmbedded'
  | 'noBases'
  | 'selectBase'
  | 'defaultBase'
  | 'setDefaultBase'
  | 'defaultBaseSet'
  | 'autoBaseCreated'
  | 'settingsRefreshFailed'
  | 'dropToCreateBase'
  | 'noDocuments'
  | 'docCount'
  | 'chunkCount'
  | 'tabDir'
  | 'operationUnconfirmed'
  | 'pathImportUnconfirmed'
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
  | 'autoRetrieveMode'
  | 'autoRetrieveModeHint'
  | 'autoRetrieveEvery'
  | 'autoRetrieveFirst'
  | 'autoRetrieveManual'
  | 'researchPlacement' | 'researchPlacementHint' | 'researchIndexer' | 'researchHarness' | 'researchDisconnect' | 'researchDisconnectHint'
  | 'acknowledgeFirst'
  | 'acknowledgeFirstHint'
  | 'autoRetrieveCitation'
  | 'autoRetrieveCitationHint'
  | 'injectUsagePrompt'
  | 'injectUsagePromptHint'
  | 'collapseWorking'
  | 'collapseWorkingHint'
  | 'showWorkingDetails'
  | 'hideWorkingDetails'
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
  | 'cacheDirBusy'
  | 'cacheDirOverlap'
  | 'cacheDirMigrate'
  | 'cacheDirOpen'
  | 'cacheDirSaved'
  | 'cacheDirMigrating'
  | 'cacheDirMigrateNone'
  | 'cacheDirSwitched'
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
  | 'embeddingSwitchWarning' | 'embeddingInheritedWarning' | 'embeddingBusy' | 'embeddingSourceMissing'
  | 'staleModelSuffix'
  | 'localModelStatusLabel'
  | 'goToSettings'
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
  | 'modelAccessRequired'
  | 'localModelsNav'
  | 'localModelsTitle'
  | 'localModelsDesc'
  | 'localModelDownload'
  | 'localModelRetry'
  | 'localModelRemove'
  | 'localModelCancel'
  | 'customRerankTitle'
  | 'customRerankHint'
  | 'customRerankAccept'
  | 'customRerankAdd'
  | 'officialSupport'
  | 'experimentalSupport'
  | 'rerankRevalidate'
  | 'rerankValidating'
  | 'rerankCandidates' | 'rerankCandidatesHint'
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
  | 'recallScoreKind'
  | 'recallFailed'
  | 'recallNotRun'
  | 'recallRerankSkipped'
  | 'recallRerankFailed'
  | 'rerank_model_not_downloaded'
  | 'rerank_model_checking'
  | 'rerank_model_unhealthy'
  | 'rerank_unsupported_model'
  | 'rerank_timeout'
  | 'rerank_invalid_response'
  | 'rerank_runtime_error'
  | 'rerank_process_crash'
  | 'rerank_circuit_open'
  | 'rerank_busy'
  | 'rerank_provider_error'
  | 'recallIncomplete'
  | 'recallTopScore'
  | 'recallRelevance'
  | 'recallCopy' | 'recallCopyManually'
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
  | 'noResults'
  | 'embeddingFailed'
  | 'confirmBulkDelete'
  | 'noLocalModels'
  | 'lexicalOnly' | 'noIndexedChunks' | 'chunksUnavailable'
  | 'lexicalOnlyHint'
  | 'embeddingNotConfigured'
  | 'exportCleanup' | 'exportReconnect' | 'exportDisconnected' | 'exportFinishing' | 'exportCancelled' | 'exportBase' | 'exportFolder' | 'exportHint' | 'exportSize' | 'exportExternal' | 'exportingBase' | 'exportResume' | 'exportIncomplete'
  | 'rebuildBase'
  | 'encoderChanged'
  | 'encoderUnverified'
  | 'rebuildHint'
  | 'previewTruncated'
  | 'incompleteChunkIndex'
  | 'chunksTruncated'
  | 'firstUploadTitle'
  | 'emptyFolder'
  | 'statusProcessing'
  | 'statusParsing'
  | 'statusImporting'
  | 'rebuildSubmitted' | 'restoreHint'
  | 'restoreKeepModel'
  | 'restoreKeepConnection'
  | 'restoreConnectionHint'
  | 'modelId'
  | 'baseUrlLabel'
  | 'apiKeyLabel'
  | 'loadMore'
  | 'kbInvocation'
  | 'kbOn'
  | 'kbOff'
  | 'personalNotices'
  | 'emptyNotices'
  | 'kbNoVisibleSelection'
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
  | 'syncQuotaStopped' | 'syncUnstarted'
  | 'syncFailed'
  | 'syncNoChanges'
  | 'statusPollFailed'
  | 'rerankLastValidated'
  | 'error'

/** Bound translate over the knowledge dictionary. */
export type Translate = (key: KnowledgeKey) => string

export const zh: Record<KnowledgeKey, string> = {
  citationCount: '无法统计 PDF 页数。请重试加载原文或查看提取的文本。',
  citationUnsupported: '无法在 PDF 查看器中打开原文。请查看提取的文本或下载原文件。',
  citationLimit: `此 PDF 超出查看器的 ${MAX_CITATION_PAGE_INDEX + 1} 页限制。请查看提取的文本或打开原文件。`,
  citationRender: '无法渲染此 PDF 页面。',
  citationEarlier: '段落来自较早的版本。请重新搜索当前文档。',
  citationVerify: '无法在引用的片段中核实这段引文。',
  citationBounds: '保存的引用指向此 PDF 范围外的页面。',
  citationDifferent: '引用的段落位于其他页面。',
  citationUnique: '无法在文档中唯一确定此段落的位置。',
  citationOcr: '高亮位置来自 OCR 文字框，识别的文本和边界可能与扫描件有差异。',
  citationOcrLimit: '此页超出 OCR 字数限制。请在原文中核实引用的段落。',
  citationMultiple: '此段落出现多次，无法核实确切位置。',
  citationOcrPaused: 'OCR 已暂停。请恢复处理后重新打开引用以定位段落。',
  citationScroll: '本页未找到引用的段落。请滚动浏览文档或查看提取的文本。',
  citationScan: '本页没有文本层，请查看提取的文本。',
  citationChunk: '未提供引用的片段。',
  citationRegion: '引用区域的原文中没有匹配项。',
  citationCheck: '本页未找到引用的段落，请查看提取的文本。',
  viewerSource: '来源',
  viewerOriginal: '原文',
  viewerDocument: '原始文档',
  viewerText: '提取的文本',
  viewerLogin: '请登录后查看此来源。',
  viewerNotDocument: '此引用不指向文档。',
  viewerSuperseded: '请重新搜索以打开最新来源。',
  viewerChanged: '来源已更改，请重新加载引用。',
  viewerLines: '第 {from}–{to} 行',
  viewerLine: '第 {line} 行',
  viewerApproximate: '已保存的段落 · 无法定位原文位置',
  viewerReturn: '返回引用位置',
  viewerLoadingText: '正在加载文本…',
  viewerOpenWeb: '打开网页',
  viewerLiveWeb: '当前网页，内容可能与索引副本不同。',
  viewerWebFailed: '网页无法加载。下方显示索引副本。',
  viewerSnapshot: '下载索引副本',
  viewerOpenOriginal: '打开原文',
  viewerReload: '重新加载引用',
  viewerEmpty: '此文档没有可预览的已保存文本。',
  viewerMissing: '未找到引用的段落。',
  viewerMissingPage: '提取的文本中未找到第 {page} 页，已打开文档开头。',
  viewerPage: '第 {page} 页',
  viewerPageOf: '第 {page} 页，共 {total} 页',
  viewerPageTitle: '《{title}》第 {page} 页',
  viewerPageTitleFallback: '原始文档',
  viewerLoadingPage: '正在加载第 {page} 页…',
  viewerFailedPage: '第 {page} 页加载失败。',
  viewerRetryPage: '重试此页',
  viewerNoDocument: '引用中没有文档。',
  viewerInvalidPage: '页码无效，请输入正整数。',
  viewerLoadingOriginal: '正在加载原文…',
  viewerLocating: '正在定位引文…',
  viewerRetryHighlight: '重试定位引文',
  viewerRetryOriginal: '重试加载原文',
  viewerBack: '返回原文',
  viewerOpenFile: '打开文件',
  viewerKnowledgeSource: '知识来源',
  viewerLink: '原文',
  viewerSetup: '正在配置模型…',
  viewerDownloading: '正在配置和下载模型…',
  researchInput: '请求', researchOutput: '结果', researchPlan: '研究计划', researchSearch: '检索', researchRead: '阅读', researchVerify: '核对引文', researchReview: '汇总', researchRetry: '重试',
  researchCredit: '将使用一次额度。', researchConfirm: '确认', researchAnswerError: '无法提交，请重试。',
  researchWait: '可能需要一些时间…', researchMode: '深度研究', researchRunning: '正在研究，可能需要一些时间…', researchComplete: '研究完成', researchIncomplete: '研究未完成', researchStopped: '研究已停止', researchPlanning: '正在规划搜索…', researchConfirmation: '等待确认…', researchNoCredit: '未确认，未使用额度。',
  viewerSetupIncomplete: '模型设置未完成',
  viewerChooseModel: '请先在设置中选择已注册的模型，然后重试。',
  viewerStarting: '正在启动…',
  viewerSetupModels: '设置缺失的模型',
  viewerSettings: '请使用具有设置权限的账户登录。',
  viewerPaused: '处理已暂停，请恢复处理后重试。',
  viewerSetupFailed: '无法启动设置，请重试。',
  pipelineTitle: '处理进度',
  pipelineEnabled: '已启用',
  pipelineRunning: '运行中',
  pipelineStopping: '正在停止…',
  pipelineStopFailed: '停止失败',
  pipelinePaused: '已暂停',
  pipelineResuming: '正在恢复…',
  pipelineCancelPending: '取消尚未确认，请在重启前检查存储并重试取消操作',
  pipelineCancelled: '已取消',
  pipelinePausedDetail: '已暂停',
  pipelineRecovering: '正在恢复文件夹导入',
  pipelineRecoveringDocuments: '正在恢复中断的文档',
  pipelineDiscovering: '正在查找文件和文件夹',
  pipelineFiles: '{n} 个文件',
  pipelineFile: '1 个文件',
  pipelineItems: '{n} 项',
  pipelineItem: '1 项',
  pipelineDocuments: '{n} 份文档',
  pipelineDocument: '1 份文档',
  pipelineDone: '已完成',
  pipelineQueue: '队列第 {n} 位',
  pipelineSeconds: '约剩 {n} 秒',
  pipelineMinutes: '约剩 {n} 分钟',
  pipelineHours: '约剩 {n} 小时',
  pipelineDays: '约剩 {n} 天',
  pipelineLeft: '剩余 {n} 项',
  pipelineSkipped: '已跳过 {n} 项',
  pipelineFailed: '失败 {n} 项',
  pipelineModeChanged: '登录模式已更改，任务暂停',
  pipelineUntilLogin: '暂停，等待登录',
  pipelinePartial: '部分完成',
  pipelineNotStarted: '{n} 项未开始',
  pipelineWorking: '处理中…',
  pipelineRetryStop: '重试停止',
  pipelineResume: '全部恢复',
  pipelinePause: '全部暂停',
  pipelineNoStatus: '无法获取处理状态。上次显示的状态可能已过期。',
  pipelineRetryStatus: '重试获取状态',
  pipelineNoProgress: '无法获取知识库进度。',
  pipelineRetryProgress: '重试获取进度',
  pipelineBlocked: '已阻止新任务。部分工作进程可能仍在运行。',
  pipelineDraining: '正在等待所有知识库完成写入并停止工作进程。',
  pipelineRestarting: '正在重启工作进程，完成后将接受新任务。',
  pipelinePausedHint: '所有知识库均已暂停处理。恢复后将继续导入、文字识别、向量化和重建索引。',
  pipelineReading: '仍可阅读文档并使用关键词搜索。',
  pipelineSignIn: '所有知识库中等待登录的任务',
  pipelineJobs: '{n} 个任务',
  pipelineJob: '1 个任务',
  pipelineSignInHint: '请使用原账号登录以恢复任务。如果任务仍在等待，请检查账号权限和对源文件的访问权限。',
  pipelineCompleted: '工作进程启动以来已完成向量化的文本数',
  pipelineUnavailable: '不可用',
  pipelineParked: '已挂起',
  pipelineActive: '工作中',
  pipelineReady: '就绪',
  pipelineWaiting: '等待中',
  pipelineAvailable: '{n} 个可用',
  pipelineScan: '扫描文件夹',
  pipelineImportTree: '导入文件和文件夹',
  pipelineImport: '导入文档',
  pipelineIdle: '空闲',
  pipelineReindex: '重建索引',
  pipelineParsing: '提取文本与文字识别',
  pipelineProcessing: '正在处理 {n} 项',
  pipelineEmbedding: '文本分块向量化',
  pipelineVectors: '已有向量的索引分块 {vectors}/{chunks}',
  pipelineNow: '当前',
  pipelineScanWarning: '扫描警告',
  pipelineReindexWarning: '重建索引警告',
  pipelineFailure: '1 项失败',
  pipelineFailures: '{n} 项失败',
  pipelineFirstThree: '仅显示前 3 项',
  pipelineIncomplete: '索引不完整',
  pipelineRepairable: '可重建 {n} 份文档。',
  pipelineRepairOne: '可重建 1 份文档。',
  pipelineRequiresSync: '重建实时来源需要同步权限。',
  pipelineStarting: '正在启动…',
  pipelineRebuild: '重建缺失的分块',
  pipelinePauseError: '无法暂停处理',
  pipelineResumeError: '无法恢复处理',
  pipelineRebuildError: '无法重建索引',
  pipelineConfirmError: '未收到处理请求的回复。请先检查当前状态，再决定是否重试。',
  pipelineRepairError: '尚未确认修复请求。请先检查知识库进度，再决定是否重试。',
  mineruLocalOption: 'MinerU（本地 / 自部署 V1）',
  mineruLocalDesc: '文件只发送到此自部署地址。服务需独立安装；此插件不下载模型，也不会自动转到云端。由 MinerU 提供解析。',
  mineruLocalUrl: '服务地址', mineruLocalKey: '服务密钥（可选）', mineruTier: '解析档位',
  mineruFlash: '极速 flash · 原生文档 / 预览', mineruBasic: '基础 basic · CPU OCR、表格、公式',
  mineruStandard: '标准 standard · 小模型 + VLM', mineruAdvanced: '高级 advanced · 更多推理计算',
  processorCheck: '测试已保存配置', processorChecking: '正在连接…',
  processorCheckSaved: '先保存处理器配置，再测试连接。测试只检查服务能力，不上传文件。',
  processorCheckSuccess: '连接成功', processingTimeout: '文档处理总超时（毫秒）',
  importConcurrency: '导入并发数',
  importConcurrencyHint: '目录导入时同时解析、分块与向量化的文档数（1–8，默认 2）。并发只让不同文档的处理相互重叠：每个文档仍使用独立的生成记录与分块写入，单个文件失败不会影响其他文件；取消后不再启动新文件。',
  structuredChunking: '按文档结构切块', structuredChunkingHint: '仅对含结构信息的文档保留表格、公式和图注单元；普通文本沿用原切块方式。',
  processingInfo: '解析来源', processingComplete: '完整', processingPartial: '部分解析', processingUnknown: '完整性未知',
  processingReused: '复用了已有证据', reparseDocument: '重新解析源文件', rechunkDocument: '复用解析结果重新切块',
  evidence: '结构证据', evidenceEmpty: '此文档没有可用的结构证据。', evidenceNext: '继续读取',
  evidenceBack: '上一段', evidenceRetry: '重新加载',
  mineruDeployTitle: 'MinerU 本地解析 · 部署预检',
  mineruDownloadSource: '模型下载源',
  mineruPythonSource: 'Python 包下载源', mineruPythonSourceHint: '用于独立 MinerU 环境，默认使用官方 PyPI。只接受 HTTPS 地址；修改后请保存并重新预检。', mineruSaveSource: '保存下载源',
  mineruCurrentInstall: '当前已验证安装目录',
  mineruPhaseAbsent: '尚未部署', mineruPhaseEnvironment: '准备隔离环境', mineruPhaseProbe: '测试 PDF 解析中', mineruPhaseReady: '已通过解析自检', mineruPhaseInterrupted: '上次任务中断，需重新预检',
  mineruServiceRunning: '服务运行中', mineruServiceStarting: '服务启动中', mineruServiceStopping: '服务停止中', mineruServiceError: '服务异常', mineruServiceStopped: '服务未运行',
  mineruCancelTask: '取消当前任务', mineruStart: '启动服务', mineruStop: '停止服务', mineruUse: '设为全局默认解析器', mineruApplied: '已设为全局默认；知识库已有的单独配置仍优先生效。',
  mineruExternalCopy: '外部模型将复制到独立安装目录，原目录保持只读；免下载不代表免磁盘占用。',
  mineruPrepare: '准备本地 MinerU', mineruNotNow: '暂不安装', mineruConfirm: '确认安装与下载',
  pythonDetect: '重新检测环境', pythonPath: 'Python 可执行文件路径', pythonVerify: '验证并记住', pythonChoose: '选择已检测到的解释器', pythonEligible: '可用于尝试部署', pythonMissing: '没有发现可用环境。可填写 Python 可执行文件路径后验证。', pythonLimited: '检测到的环境较多；未显示的环境可手动指定。', pythonHint: '检测不会安装软件。需稳定版 64 位 CPython 3.10–3.14，并包含 venv 和 ensurepip。通过检测不代表 MinerU 依赖或解析已验证。', pythonStages: '部署验证进度', pythonRemembered: '已记住的路径', pythonRefreshHint: '路径已从浏览器设置恢复。部署前请重新检测，确认解释器仍可用。', pythonManualHint: '例如 Windows：C:\\Python313\\python.exe；macOS/Linux：/usr/bin/python3。', pythonOtherDetected: '其他检测到的环境', pythonDetectedDetails: '已检测到的 Python 详情', pythonSource: '发现来源', pythonVersion: '版本', pythonArchitecture: '架构', pythonStepInterpreter: '解释器', pythonStepEnvironment: '隔离环境', pythonStepDependencies: '依赖', pythonStepInference: '真实解析', pythonReasonProbe: '无法启动或读取解释器信息', pythonReasonVersion: '需使用 Python 3.10–3.14', pythonReasonImplementation: '仅支持 CPython', pythonReasonArchitecture: '需 64 位 Python', pythonReasonPrerelease: '需使用正式稳定版', pythonReasonThreaded: '暂不支持自由线程构建', pythonReasonVenv: '缺少 venv 模块', pythonReasonPip: '缺少 ensurepip 模块',
  mineruManagedPreview: '实验性托管部署：目前仅 Basic / ONNX，使用选定 Python 创建独立环境，不修改原有环境。尚未通过真实模型和跨平台实机验收。Standard/Advanced 暂请使用外部服务。',
  mineruConfirmPreparation: '将在所选目录创建独立 Python 环境，从 PyPI 安装 MinerU 4.0.6 及依赖，从 Hugging Face 下载固定版本模型，并用公开测试 PDF 自检。运行环境总占用尚不确定，请预留额外空间。请确认接受上游软件与模型各自的许可证；不会自动切换现有解析配置。',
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
  panelNeedsRead: '已登录。打开知识库面板需要 read 权限。请联系管理员。',
  authLoading: '正在验证登录状态…',
  signIn: '登录',
  signOut: '退出登录',
  username: '域账号',
  password: '密码',
  setAdminPassword: '设置管理员密码',
  adminPasswordHint: '至少 10 个字符。密码以 scrypt 哈希保存在本机，不会发送给模型。',
  setupToken: '首次设置令牌',
  setupTokenHint: '首次设置需要一个一次性令牌；它打印在服务日志中。',
  signInHintSetup: '首次使用：为这个知识库设置管理员密码。',
  signInHintLocal: '输入管理员密码以继续。',
  signInHintAd: '使用域账号登录；每个文档的读取权限会用你自己的 Kerberos 票据校验。',
  adSignInHint: '需要 Samba/Kerberos 环境；登录会话在服务重启后失效。',
  signInFailed: '登录失败',
  shared: '共享',
  availableToEveryone: '所有登录用户可见',
  sharedHint: '开启后，任何已登录用户都可以检索这个知识库，不再逐个文件检查 SMB 权限。',
  sourceKind: '来源类型',
  sourceInternal: '普通知识库（文件 / 文本 / 网页）',
  sourceSharePoint: 'SharePoint / OneDrive（Microsoft Graph）',
  sharePointTarget: '站点 URL、OneDrive 账号或驱动器 ID',
  sharePointTargetHint: '例如 https://contoso.sharepoint.com/sites/HR、alice@contoso.com 或 b!driveId。创建时通过 Graph 解析站点和默认驱动器。',
  sharePointConnection: 'Microsoft Graph 应用凭据（管理员）',
  sharePointConnectionHint: '使用仅应用身份的客户端凭据流程；需要 Sites.Read.All（或 Sites.Selected）应用权限并已授予管理员同意。',
  sharePointTenantId: '租户 ID',
  sharePointClientId: '客户端 ID',
  sharePointClientSecret: '客户端密钥',
  sharePointSecretSaved: '已保存密钥；留空表示不修改。',
  sharePointBaseUrl: 'Graph 根地址（可选）',
  sharePointTokenUrl: '令牌端点（可选）',
  sharePointSaveScope: '创建前会先保存全局 Graph 连接设置。即使创建知识库失败，这些更改仍然生效。',
  sharePointSettingsSaved: '已保存全局 Graph 连接设置',
  syncNow: '同步',
  syncRunning: '同步中…',
  sharePointPending: '待重试 {count} 项', sharePointReplay: '需重新检查变更，待重试总数未知',
  sharePointNeverSynced: '尚未同步',
  sharePointLastSync: '上次同步',
  sharePointSyncSummary: '新增 {created}，更新 {updated}，删除 {deleted}，失败 {failed}',
  sharePointSyncFailed: '同步失败',
  sharePointSyncPartial: '同步未完成，请再次同步',
  sharePointSyncReturned: '本轮同步已结束，请联系管理员查看详情。',
  sharePointSource: 'Graph 驱动器',
  oneDriveFolder: 'OneDrive 文件夹',
  oneDriveConnect: '连接 OneDrive',
  oneDriveAuthorize: '在 Microsoft 中登录',
  oneDriveWaiting: '正在等待 Microsoft 授权',
  oneDrivePath: '文件夹路径（例如 Demo/Aster）',
  oneDrivePreview: '预览文件夹',
  oneDriveConfirm: '确认此文件夹',
  oneDriveSync: '同步文件夹',
  oneDriveSyncing: '正在同步 OneDrive',
  oneDriveDisconnect: '断开连接',
  oneDrivePersonal: '个人 Microsoft 帐户',
  oneDriveBusiness: '工作或学校帐户',
  oneDriveCreated: '新增',
  oneDriveUpdated: '更新',
  oneDriveUnchanged: '未变更',
  oneDriveRemoved: '移除',
  oneDriveSkipped: '跳过',
  oneDriveFailed: '失败',
  sharePointStatus: '同步状态',
  newBase: '新建知识库',
  baseName: '名称',
  baseDescription: '描述',
  create: '创建',
  cancel: '取消',
  save: '保存',
  delete: '删除',
  rename: '重命名',
  renameDoc: '重命名文档',
  documentTitle: '文档标题',
  modelQwenDescription: '1024 维 · 中文检索 · last-token 池化',
  modelBgeZhDescription: '512 维 · 中文检索 · CLS 池化',
  modelBgeEnDescription: '384 维 · 英文检索 · CLS 池化',
  modelGteDescription: '384 维 · mean 池化',
  modelE5Description: '384 维 · 多语言 · mean 池化',
  modelRerankDescription: '本地重排 · 单 logit 跨编码器 · sigmoid · 双语（约 280MB）',
  modelCustomDescription: '自定义本地重排 · 实验性 · 需要兼容性验证',
  modelNeedsValidation: '模型已下载，使用前需要完成兼容性验证',
  embeddingNeedsValidation: '模型已下载，正在或等待隔离运行时兼容性验证',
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
  noDocsHint: '粘贴文本、上传文件或导入网页，开始积累知识',
  baseSettings: '知识库设置',
  editBase: '编辑知识库',
  confirmDeleteDoc: '删除该文档及其全部分块？',
  uploaded: '已导入',
  uploadAccepted: '个文件已接收，等待处理',
  importFailed: '导入失败',
  tooManyFiles: '单次最多选择 {count} 个文件，请分批导入',
  listEndReached: '已到底',
  unsupportedFilesSkipped: '已跳过 {count} 个不支持的文件',
  folderFileUnconfirmed: '无法确认 {name} 是否已上传。另有 {count} 个文件未提交。请先检查文档列表，再重试。',
  folderUnconfirmed: '个文件尚未提交。请先检查是否已创建目标文件夹，再重试。',
  folderRefreshFailed: '无法刷新文件列表。请在重试上传之前检查已提交的文件。',
  folderPaused: '个文件尚未提交。恢复处理后，继续上传此文件夹。',
  continueFolder: '继续上传文件夹',
  existingFilesKept: '个已有文件已保留',
  uploadPaused: '个文件尚未提交，处理已暂停。恢复后请重新选择这些文件。',
  uploadUnconfirmed: '个文件尚未确认或未提交。重试前请检查列表。',
  fileTooLarge: '「{name}」超过浏览器上传上限 90 MiB，已跳过。可通过服务器路径导入。',
  noSupportedFiles: '所选内容中没有支持的文件（隐藏文件与不支持的格式已跳过）',
  emptyFilesSkipped: '已跳过 {count} 个空文件',
  skippedFiles: '已跳过 {count} 个不支持的文件',
  bulkReindexRequiresSync: '跳过 {count} 项（需要同步权限）',
  taskOverlap: '所选项目或其子项目正在处理。未提交新任务，请在处理完成后重试。',
  bulkLimit: '请每次选择不超过 {count} 个项目。文件夹计为一个项目。',
  bulkReindexSkipped: '跳过处理中 {count}',
  bulkReindexNone: '所选文档都还在处理中，稍后再试',
  dragToUpload: '松开上传文件',
  pdfTooLarge: '文件超过 100 MiB，无法内嵌预览。',
  pdfDownload: '下载原始 PDF',
  pdfPreviewFailed: 'PDF 预览加载失败',
  ocrTitle: 'OvisOCR3 扫描件识别',
  ocrDesc: '已调优的 OvisOCR3 管道会把扫描版 PDF 转成带页码的 Markdown。可由本插件下载固定版本并校验哈希；已存在的 legacy 安装会被自动识别，且不会被改写。',
  ocrDownload: '下载 OCR 模型',
  ocrRemove: '删除 OCR 模型',
  ocrInstall: '安装 OCR 管线',
  ocrRemovePartial: '清理未完成的 OCR 安装',
  ocrRemovePipeline: '移除 OCR 管线',
  ocrConfirmRemove: '再次点击确认移除',
  ocrStateIdle: '未安装',
  ocrStateDownloading: '下载中',
  ocrStateVerifying: '校验中',
  ocrStateInstalling: '安装中', ocrStateFinalizing: '正在完成安装',
  ocrStateReady: '就绪',
  ocrStateDetected: '已检测到',
  ocrStateError: '安装失败',
  ocrLegacyDetectedHint: '已检测到既有安装（legacy）。托管安装不会覆盖或移除它，因此这里不提供安装按钮。',
  ocrInstallDir: '安装目录',
  ocrInstallUnsupported: '托管安装需要 Linux x86-64。',
  ocrInstallDirHint: '留空使用 <DSH_HOME>/storages/knowledge-ocr3/ocr3。安装会下载约 1.7GB 的固定版本模型并创建独立 Python 环境；不会改动 legacy 安装。',
  processorBuiltinDesc: '内置处理器：本地解析全部支持格式；扫描件 PDF 由 OvisOCR3 自动识别（可在设置中安装固定版本管线）',
  processorMineruDesc: 'PDF 会上传到配置的 MinerU 云服务，失败可回退本地解析并记录警告。在 mineru.net 获取 API Key。',
  perBaseHint: '留空则使用全局设置',
  scopeBase: '当前知识库',
  scopeGlobal: '全局默认',
  inheritApiKey: '使用全局 API 密钥',
  inheritPending: '保存后使用全局密钥',
  scopeBaseHint: '未修改的选项沿用原配置。文本设为全局值可取消覆盖。数字和开关修改后独立保存。召回测试使用当前知识库的配置。',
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
  searchPlaceholder: '输入测试 Query...',
  searchButton: '检索',
  searchMode: '检索方式',
  modeAuto: '自动',
  modeHybrid: '混合（BM25 + 向量）',
  modeVector: '向量',
  modeLexical: '关键词',
  searchModeHint: '自动会按索引和嵌入配置选择可用通道；向量需要嵌入模型和向量索引；关键词只走 BM25。',
  threshold: '相似度阈值',
  settings: '设置',
  usageStatus: '状态',
  usageLimit: '限额',
  usageActions: '操作',
  usageActive: '已启用',
  usageDisabled: '已停用',
  usageEnable: '启用',
  usageDisable: '停用',
  usageSignIns: '最近登录记录',
  usageSignedIn: '登录成功',
  usageFailed: '登录失败',
  usageService: '服务搜索汇总',
  usageReadOnly: '只读',
  usage: '用量', usageHint: '按用户汇总的搜索计量与存储估算（仅管理员可见）。',
  usageResearch: '深度研究次数', usageResearchers: '研究用户数', usageUnknownResearch: '未关联用户的研究',
  usageLastResearch: '最近完成时间', usageResearchHint: '只有已完成的深度研究才计入点数。',
  workHistory: '查看研究记录', workStarted: '开始时间', workSteps: '已预留步骤', workCredits: '点数', workTotal: '已计量词元',
  workOlder: '较早记录', workNewer: '较新记录', workComplete: '完成', workPartial: '部分完成', workCancelled: '已取消', workUnavailable: '不可用',
  workMinutes: '总分钟数', workCredit: '分钟/点数', workToken: '分钟/词元', workQueue: '排队分钟', workBusy: '估计推理分钟',
  workCalls: '已计量/调用', workInput: '输入词元', workOutput: '输出词元', workOutcomes: '完成/部分/取消/失败', workRate: '输出词元/秒',
  workHint: '索引服务器自确认到结束的时间包含部分和取消的研究。每点时间只计算已完成的计时研究。词元比率只使用计量完整的研究。推理时间扣除已知等待时间，并非硬件利用率。',
  usageUsers: '用户', usageSearches: '搜索次数', usageTokens: '令牌数', usageStorageGb: '存储 (GB)', usageAvgLatency: '平均延迟',
  usageUser: '用户', usageLastSeen: '最近活跃', usageStorageShare: '存储占用', usageActivityByUser: '按用户搜索 / 令牌',
  usageDailySearches: '每日搜索（近 30 天）', usageEmpty: '暂无用量记录。', usageLoading: '正在加载用量…',
  usageLoadFailed: '用量数据加载失败。', usageNoSearches: '此时段没有搜索记录。', usageNoStorage: '暂无存储记录。', usageOther: '其他',
  usageQuotaScope: '配额覆盖上传与非管理员的服务器路径导入；SharePoint/OneDrive 同步由管理员配置的来源驱动，按增量同步，不计入此上限。',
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
  mmrDiversity: 'MMR 相关性权重（0=关，1=无重复惩罚）',
  rrfVectorWeight: '向量融合权重',
  rrfVectorWeightHint: '混合检索中向量 lane 的相对权重（0.1–5，1=均衡；语义问题可调大）',
  siblingChunks: '上下文拼接',
  siblingChunksHint: '每个命中结果附带相邻分块的数量（0–3，0=关；让回答获得完整段落上下文）',
  batchSize: 'embedding 批大小',
  embeddingBatchHint: '多设备池一次分配最多 128 段，各设备再分批处理。单个本地工作进程每批最多 8 段，内存不足时自动减小。远程服务拒绝过大的批次时会减半重试。修改批量无需重建知识库。',
  embeddingEffectiveBatch: '单进程批次上限 / 多设备分配上限',
  localEmbeddingCpuReserve: '预留 CPU 核心数',
  localEmbeddingCpuReserveHint: '自动为本地模型分配 CPU 资源时，为其他任务预留的核心数（0–64，默认 4）。手动设置的线程数保持不变。',
  localEmbeddingCpuReserveInvalid: '请输入 0 到 64 之间的整数。',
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
  directoryScanRunning: '正在扫描目录',
  directoryScanSynced: '目录已同步',
  directoryScanPartial: '部分同步，请联系管理员查看详情',
  directoryScanProgress: '已扫描条目',
  pdfFormatUnknown: '无法识别 PDF 格式，可下载原文件查看。',
  directoryScanReconnecting: '正在重新连接以查询扫描进度',
  directoryScanUnconfirmed: '未找到本次扫描的完成记录，请查看来源状态后重试',
  fileBind: '绑定磁盘文件',
  directoryBind: '绑定磁盘目录',
  directoryUnboundHint: '上传的是文件副本；绑定服务端绝对路径后可同步新增、修改和删除。',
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
  statsTokens: '≈ Token',
  statsDims: '向量维度',
  dimensionProbeFailed: '嵌入模型探测失败',
  dimensionProbing: '探测中…',
  embedded: '已向量化',
  notEmbedded: '未向量化',
  noBases: '暂无知识库',
  selectBase: '选择一个知识库',
  defaultBase: '默认知识库',
  setDefaultBase: '设为默认知识库',
  defaultBaseSet: '已设为默认知识库',
  autoBaseCreated: '已创建知识库「{name}」',
  settingsRefreshFailed: '设置已保存，部分内容未刷新。请重新加载页面。',
  dropToCreateBase: '拖入文件即可自动创建知识库并导入',
  noDocuments: '暂无数据源',
  docCount: '个文档',
  chunkCount: '个分块',
  tabDir: '目录',
  operationUnconfirmed: '无法确认操作是否完成。请先检查处理进度和文档列表，再决定是否重试。',
  pathImportUnconfirmed: '无法确认路径导入是否完成。任务可能仍在运行，请先检查处理进度和文档列表，再决定是否重试。',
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
  rerankBaseUrl: '重排接口地址',
  rerankApiKey: '重排 API Key（可选）',
  rerankHint: '对初步召回结果重新排序的模型，可提升最终片段相关性。',
  modelLabel: '模型',
  elapsed: '耗时',
  reranked: '已重排',
  recallTest: '召回测试',
  addSource: '添加数据源',
  docProcessing: '文档处理',
  docProcessingHint: '文档预处理将在文档导入时自动执行，选择合适的处理服务商可提升文档解析质量',
  processorBuiltin: '内置解析器（PDF / DOCX / PPTX / XLSX / EPUB / HTML / 文本）',
  smartChunk: '智能分段',
  smartChunkHint: '自动沿 Markdown 结构（标题、代码块、段落）分段，尽量保留完整代码块。超出分段大小时会切分代码块。关闭后仅按分隔符切分。',
  semanticChunk: '语义分块',
  semanticChunkHint: '对段落做嵌入并合并语义相近的相邻段（需要已配置嵌入模型；关闭则按标题/段落分块）',
  semanticChunkThreshold: '合并阈值',
  semanticChunkThresholdHint: '相邻段落余弦相似度低于该值（默认 0.75）时另起一块；调高 → 块更碎、更聚焦',
  chunkTokenLimit: '分块 Token 上限',
  chunkTokenLimitHint: '超过该 token 数的块会在句号/逗号/空格等边界处继续切分（0 = 不限制）；本地模型建议设为模型上下文窗口以内',
  conflictStrategy: '同名文件策略',
  conflictStrategyHint: '导入文件与库内同名时：重命名（自动加 _1 后缀）/ 替换 / 保留已有文件并跳过上传',
  conflictRename: '重命名（自动 _1 后缀）',
  conflictReplace: '替换旧文件',
  conflictKeep: '保留现有文件并跳过上传',
  urlRefreshHours: 'URL 自动刷新（小时）',
  urlRefreshHoursHint: '超过该时长的 URL 文档每小时自动重新抓取并更新索引（0 = 关闭）',
  resumeInterrupted: '重启后自动恢复中断的导入',
  resumeInterruptedHint: '关闭后，重启时中断的导入标记为失败（需手动重建），不再自动重跑嵌入（Cherry Studio 行为）',
  autoRetrieve: '自动检索（用户消息进来时预检索并注入相关背景）',
  injectUsagePrompt: '可用知识库提示',
  injectUsagePromptHint: '每次请求仅提示库名；关闭不影响知识库工具或自动检索',
  collapseWorking: '折叠工作详情',
  collapseWorkingHint: '将上下文注入、思考与工具调用折叠为一行不可展开的 Working 行',
  showWorkingDetails: '显示工作详情',
  hideWorkingDetails: '隐藏工作详情',
  autoRetrieveHint: '开启后，模型回答事实性问题时自动使用知识库内容，无需显式提到“知识库”；关闭后仅按需调用（knowledge_search 工具 + 显式请求）',
  autoRetrieveMode: '自动检索时机',
  autoRetrieveModeHint: '可选择每条消息自动检索、每个智能体首次成功添加参考内容后停止，或仅在模型调用 knowledge_search 时检索。未找到结果时可继续自动检索。',
  autoRetrieveEvery: '每条消息',
  autoRetrieveFirst: '每个智能体首次成功时',
  autoRetrieveManual: '手动（模型请求时）',
  researchPlacement: '深度研究',
  researchPlacementHint: '索引服务器可在离线后继续运行。Harness 使用当前聊天模型并在最后一位查看者离开后暂停研究。',
  researchIndexer: '索引服务器',
  researchHarness: 'Harness',
  researchDisconnect: '暂停前等待（秒）',
  researchDisconnectHint: '允许 0–300 秒重新连接。请在五分钟期限内重新打开聊天以继续。',
  acknowledgeFirst: '检索前先回应',
  acknowledgeFirstHint: '让模型先说明理解了什么、将去查找，然后开始检索。',
  autoRetrieveCitation: '自动检索时要求引用来源标签',
  autoRetrieveCitationHint: '关闭后仍会注入参考资料和“不可信内容”边界，只是不再要求模型输出 [source: …] 标签；引用信息仍保留在注入内容里',
  autoRetrieveWeight: '自动检索权重（每库匹配数上限，0 = 不参与）',
  autoRetrieveWeightHint: '每次自动检索时，该库最多提供的匹配数（0–5，默认 3）。相邻分块可作为额外上下文。设为 0 则排除该库。',
  localWorkerIdleTimeoutMs: '本地模型 worker 空闲超时（毫秒，0 = 模型常驻）',
  localWorkerIdleTimeoutMsHint: '超时后卸载用于索引的本地 ONNX 嵌入模型和重排模型。设为 0 可让模型常驻内存。查询和多设备加速进程不受此设置控制。如需释放这些资源，请暂停全部处理。',
  imageCaptionHint: '图表描述（可选）：用视觉模型描述 PDF 中的图片/图表，描述文本可被检索',
  imageCaptionOff: '关闭',
  imageCaptionOpenAI: 'OpenAI 兼容视觉模型',
  imageCaptionOllama: 'Ollama 本地视觉模型',
  cacheDirTitle: '本地模型缓存目录',
  cacheDirHint: '嵌入和重排模型使用此目录。支持 ~，留空使用默认路径。OCR 安装目录单独设置。如需移动现有文件，请在保存新路径前选择「迁移模型到此处」。',
  cacheDirBrowse: '选择文件夹',
  cacheDirMigrating: '正在迁移模型…',
  cacheDirBusy: '请等待索引、模型下载、验证和其他缓存操作完成后再重试。',
  cacheDirOverlap: '请确保新旧模型缓存目录都与 MinerU 托管目录分开。',
  cacheDirMigrate: '迁移模型到此处',
  cacheDirOpen: '打开目录',
  cacheDirSaved: '缓存目录已切换。现有文件仍在原目录。',
  cacheDirMigrateNone: '已在使用模型缓存目录 {to}',
  cacheDirSwitched: '模型缓存已切换到 {to}。原目录中没有可迁移的模型文件。',
  ollamaTitle: 'Ollama 模型',
  ollamaDesc: '通过 Ollama API 下载模型（嵌入、视觉等），下载后可在知识库设置中选用（嵌入提供方选 Ollama）。需先安装并启动 Ollama：https://ollama.com/download',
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
  thresholdHint: '过滤重排分数或纯向量检索的余弦相似度（包括自动或混合检索回退到纯向量时）。不影响原始关键词或混合分数。数值越高越严格。',
  embeddingInheritedWarning: '重建会创建副本，原知识库仍会继承全局设置。请通过 API 为原知识库明确指定当前嵌入配置，或在验证副本后再停用并移除原知识库。',
  providerLocal: '本地模型',
  localModelHint: '隔离子进程推理（transformers.js），按需加载；首次使用需下载模型权重。模型为 Hugging Face 仓库 id，默认 onnx-community/Qwen3-Embedding-0.6B-ONNX',
  noLocalModelsReady: '暂无已下载的本地模型，请到「设置 → 本地模型」下载',
  noOllamaModels: '暂无已安装的 Ollama 模型，请在「设置 → 本地模型」拉取',
  selectModelPlaceholder: '请选择模型',
  ollamaUnreachable: '无法连接 Ollama（检查地址或是否已启动）',
  embeddingSwitchWarning: '更改嵌入服务、模型或地址需要重建已有向量的知识库。请使用「重建知识库」。',
  embeddingBusy: '请等待索引完成后再启用向量化。',
  embeddingSourceMissing: '请先恢复缺失的源文档，再启用向量化。',
  staleModelSuffix: '（未安装）',
  localModelStatusLabel: '本地嵌入模型',
  goToSettings: '去设置',
  localModelDownloadingTitle: '本地嵌入模型下载中',
  localModelNotReadyTitle: '本地嵌入模型未就绪',
  localModelNotReadyHint: '未就绪前导入的内容只能关键词检索，无法向量化。请下载或检查本地模型。',
  localModelErrorTitle: '本地嵌入模型加载失败',
  openFolder: '打开',
  conflictDialogTitle: '同名文件',
  conflictDialogMessage: '所选文件中或目标文件夹中有 {count} 个重复的文件名。请选择处理方式。',
  conflictKeepAll: '全部重命名（保留两者）',
  conflictReplaceAll: '替换现有',
  conflictSkipped: '个同名文件已跳过（保留现有）',
  localModelReady: '本地模型就绪',
  localModelDownloading: '模型下载中',
  localModelError: '模型加载失败',
  modelAccessRequired: '需要模型管理权限或读取和设置权限。',
  localModelsNav: '本地模型',
  localModelsTitle: '本地模型',
  localModelsDesc: '下载、验证并管理本地嵌入和重排模型；只有通过健康检查的重排模型才会出现在知识库设置中。',
  localModelDownload: '下载',
  localModelRetry: '重试',
  localModelRemove: '删除',
  localModelCancel: '取消',
  customRerankTitle: '高级：添加自定义本地 reranker',
  customRerankHint: '实验性功能：仅支持无需远程自定义代码、并能返回单 logit 的 Hugging Face ONNX sequence-classification 模型。',
  customRerankAccept: '我了解自定义模型属于实验性支持，并同意下载后执行本地兼容性自检',
  customRerankAdd: '添加并验证',
  officialSupport: '官方支持',
  experimentalSupport: '实验性',
  rerankRevalidate: '重新验证',
  rerankValidating: '正在验证兼容性',
  rerankCandidates: '重排候选数上限',
  rerankCandidatesHint: '0 表示对全部候选结果进行重排。正数上限不会低于请求的结果数。',
  localRerankTimeoutMs: '本地重排超时（毫秒）',
  localRerankTimeoutHint: '包含排队等待；超时后保留原始检索顺序，并自动隔离卡住的重排进程。',
  hfMirror: 'Hugging Face 镜像站',
  hfMirrorHint: '无法直连 huggingface.co 时填镜像地址（如 https://hf-mirror.com），立即生效；留空使用官方源或 HF_ENDPOINT 环境变量。',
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
  recallScoreKind: '评分方式',
  recallFailed: '检索未成功。',
  recallNotRun: '未执行检索。',
  recallRerankSkipped: '已跳过重排。',
  recallRerankFailed: '重排失败。',
  rerank_model_not_downloaded: '尚未下载重排模型。',
  rerank_model_checking: '正在下载或验证模型，请稍后重试。',
  rerank_model_unhealthy: '模型未通过健康检查，请重新验证。',
  rerank_unsupported_model: '请检查配置，当前模型不受支持。',
  rerank_timeout: '重排超时。',
  rerank_invalid_response: '重排分数无效。',
  rerank_runtime_error: '模型运行时出错。',
  rerank_process_crash: '重排进程异常退出。',
  rerank_circuit_open: '连续失败后已临时暂停，请稍后重试。',
  rerank_busy: '重排队列繁忙，请稍后重试。',
  rerank_provider_error: '无法完成重排服务请求。',
  recallIncomplete: '部分或全部检索失败',
  recallTopScore: '最高',
  recallRelevance: '得分',
  recallCopy: '复制引用',
  recallCopyManually: '无法访问剪贴板。请选择并复制下方的引用。',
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
  selectAll: '全选',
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
  syncQuotaStopped: '已达到配额，部分文件夹可能尚未扫描', syncUnstarted: '至少有 {count} 个文件未开始处理',
  syncFailed: '失败',
  syncNoChanges: '未检测到变化',
  statusPollFailed: '状态刷新失败',
  rerankLastValidated: '最近验证：',
  noLocalModels: '暂无本地模型',
  noIndexedChunks: '此文档没有可搜索的文本片段。',
  chunksUnavailable: '无法加载已索引的文本片段。请重新打开文档再试。',
  lexicalOnly: '仅关键词',
  lexicalOnlyHint: '未配置向量化模型，当前仅关键词检索。点右上角「设置」配置嵌入模型可启用语义检索',
  embeddingNotConfigured: '本知识库未配置向量化，目前仅关键词检索。点「去设置」选择嵌入模型（OpenAI / Ollama / 本地模型），保存后重新索引即可启用语义召回。',
  exportCleanup: '导出已保存。临时文件将在下次启动时清理。', exportReconnect: '重新查询进度',
  exportDisconnected: '暂时无法确认导出状态。请重新连接后查询进度，避免重复导出。关闭前请保存这两个编号。',
  exportFinishing: '正在完成导出，无法取消', exportCancelled: '导出已取消。未生成归档。',
  exportBase: '导出知识库', exportFolder: '索引服务器上已有文件夹的绝对路径',
  exportHint: '暂时暂停所有知识库的处理并生成未加密的 .tar.7z 文件。完成后恢复原有状态。请选择受保护的文件夹。',
  exportSize: '压缩前估算大小（不含额外 OCR 资源）', exportExternal: '仅含引用的外部原件',
  exportingBase: '正在导出', exportResume: '导出已保存。恢复处理失败，请检查工作进程并手动恢复。', exportIncomplete: '未完成的条目',
  rebuildBase: '重建知识库',
  encoderChanged: '本地模型文件已更改。仍可使用关键词搜索。',
  encoderUnverified: '尚未验证本地模型。仍可使用关键词搜索。',
  rebuildHint: '嵌入模型已更改，现有向量与新模型不匹配，请重建知识库以重新生成向量。',
  previewTruncated: '内容过大，仅显示前 {count} 字符。',
  incompleteChunkIndex: '分块索引不完整，请重新索引文档。',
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
  statusInterrupted: '已中断',
  noActiveProcessing: '没有正在进行的处理任务可取消',
  errorInterrupted: '导入因程序关闭而中断——请重建以继续',
  errorDimensionMismatch: '嵌入向量维度不匹配（已切换模型？）——请使用「重建知识库」以新模型重建',
  errorParseFailed: '文档解析失败',
  errorEmbeddingProvider: '嵌入服务/模型调用失败',
  statusImporting: '导入中',
  rebuildSubmitted: '已提交重建请求。关闭此面板不会取消重建。',
  restoreHint: '复制后，请在切换前重新启用文件夹自动同步并确认权限。将使用当前嵌入模型新建一个知识库，并重新索引所有文档。可选更换嵌入模型（换模型重建）。',
  restoreKeepModel: '沿用原库配置',
  restoreKeepConnection: '沿用原库的连接设置',
  restoreConnectionHint: '留空将移除副本的对应设置，并使用全局设置。',
  modelId: '模型 ID',
  baseUrlLabel: 'API 地址',
  apiKeyLabel: 'API Key',
  loadMore: '加载更多',
  kbInvocation: '知识库调用',
  kbOn: '开',
  kbOff: '关',
  personalNotices: '通知', emptyNotices: '暂无通知',
  kbNoVisibleSelection: '已选知识库不可用',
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
  ...citationReasons,
  viewerSource: 'Source',
  viewerOriginal: 'Original',
  viewerDocument: 'Original document',
  viewerText: 'Extracted text',
  viewerLogin: 'Sign in to view this source.',
  viewerNotDocument: 'This citation is not a document source.',
  viewerSuperseded: 'Search again to open the current source.',
  viewerChanged: 'The source changed. Reload the citation.',
  viewerLines: 'Lines {from}–{to}',
  viewerLine: 'L{line}',
  viewerApproximate: 'Saved passages · original text positions unavailable',
  viewerReturn: 'Return to citation',
  viewerLoadingText: 'Loading text…',
  viewerOpenWeb: 'Open webpage',
  viewerLiveWeb: 'Live webpage. Content may differ from the indexed copy.',
  viewerWebFailed: 'The webpage could not be loaded. Showing the indexed copy.',
  viewerSnapshot: 'Download indexed copy',
  viewerOpenOriginal: 'Open original',
  viewerReload: 'Reload citation',
  viewerEmpty: 'This document has no stored text to preview.',
  viewerMissing: 'The cited passage could not be located.',
  viewerMissingPage: 'Page {page} could not be located in the extracted text. Opened at the beginning.',
  viewerPage: 'Page {page}',
  viewerPageOf: 'Page {page} of {total}',
  viewerPageTitle: 'Page {page} of {title}',
  viewerPageTitleFallback: 'the original document',
  viewerLoadingPage: 'Loading page {page}…',
  viewerFailedPage: 'Page {page} could not load.',
  viewerRetryPage: 'Retry page',
  viewerNoDocument: 'The citation did not include a document.',
  viewerInvalidPage: 'Invalid page number. Use a positive whole number.',
  viewerLoadingOriginal: 'Loading original page…',
  viewerLocating: 'Locating passage…',
  viewerRetryHighlight: 'Retry highlight',
  viewerRetryOriginal: 'Retry original',
  viewerBack: 'Back to original',
  viewerOpenFile: 'Open file',
  viewerKnowledgeSource: 'Knowledge source',
  viewerLink: 'original',
  viewerSetup: 'Configuring models…',
  viewerDownloading: 'Configuring and downloading models…',
  researchInput: 'IN', researchOutput: 'OUT', researchPlan: 'Research plan', researchSearch: 'Search', researchRead: 'Read passage', researchVerify: 'Verify quote', researchReview: 'Review findings', researchRetry: 'Retry',
  researchCredit: 'This will use one credit.', researchConfirm: 'Confirm', researchAnswerError: 'Could not send your choice. Please try again.',
  researchWait: 'This might take a while.', researchMode: 'Deep research', researchRunning: 'Researching… This might take a while.', researchComplete: 'Research complete', researchIncomplete: 'Research incomplete', researchStopped: 'Research stopped', researchPlanning: 'Planning the search…', researchConfirmation: 'Waiting for confirmation…', researchNoCredit: 'Not confirmed. No credit used.',
  viewerSetupIncomplete: 'Model setup incomplete',
  viewerChooseModel: 'Select a registered model in Settings before retrying setup.',
  viewerStarting: 'Starting…',
  viewerSetupModels: 'Set up missing models',
  viewerSettings: 'Sign in with settings permission.',
  viewerPaused: 'Processing is paused. Resume processing and try again.',
  viewerSetupFailed: 'Could not start setup. Please retry.',
  pipelineTitle: 'Pipeline',
  pipelineEnabled: 'Enabled',
  pipelineRunning: 'Running',
  pipelineStopping: 'Stopping…',
  pipelineStopFailed: 'Stop failed',
  pipelinePaused: 'Paused',
  pipelineResuming: 'Resuming…',
  pipelineCancelPending: 'cancellation unconfirmed, check storage and retry cancellation before restarting',
  pipelineCancelled: 'cancelled',
  pipelinePausedDetail: 'paused',
  pipelineRecovering: 'Recovering folder import',
  pipelineRecoveringDocuments: 'Resuming interrupted documents',
  pipelineDiscovering: 'Discovering files and folders',
  pipelineFiles: '{n} files',
  pipelineFile: '1 file',
  pipelineItems: '{n} items',
  pipelineItem: '1 item',
  pipelineDocuments: '{n} documents',
  pipelineDocument: '1 document',
  pipelineDone: 'done',
  pipelineQueue: 'queue #{n}',
  pipelineSeconds: '~{n}s left',
  pipelineMinutes: '~{n}m left',
  pipelineHours: '~{n}h left',
  pipelineDays: '~{n}d left',
  pipelineLeft: '{n} left',
  pipelineSkipped: '{n} skipped',
  pipelineFailed: '{n} failed',
  pipelineModeChanged: 'suspended after sign-in mode change',
  pipelineUntilLogin: 'suspended until sign-in',
  pipelinePartial: 'partial',
  pipelineNotStarted: '{n} not started',
  pipelineWorking: 'Working…',
  pipelineRetryStop: 'Retry stop',
  pipelineResume: 'Resume all',
  pipelinePause: 'Pause all',
  pipelineNoStatus: 'Processing status unavailable. The last known state may be out of date.',
  pipelineRetryStatus: 'Retry status',
  pipelineNoProgress: 'Base progress unavailable.',
  pipelineRetryProgress: 'Retry progress',
  pipelineBlocked: 'New work is blocked. Some workers may still be running.',
  pipelineDraining: 'Waiting for writes and workers to finish across all bases.',
  pipelineRestarting: 'Restarting workers before admitting new work.',
  pipelinePausedHint: 'Processing is paused across all bases. Imports, OCR, embedding and reindexing will continue when resumed.',
  pipelineReading: 'Reading and lexical search are available.',
  pipelineSignIn: 'Waiting for sign-in across all bases',
  pipelineJobs: '{n} jobs',
  pipelineJob: '1 job',
  pipelineSignInHint: 'Sign in with the original account to resume. If work remains pending, check its permissions and access to the source.',
  pipelineCompleted: 'Embedding texts completed since worker startup',
  pipelineUnavailable: 'unavailable',
  pipelineParked: 'parked',
  pipelineActive: 'active',
  pipelineReady: 'ready',
  pipelineWaiting: 'waiting',
  pipelineAvailable: '{n} available',
  pipelineScan: 'Scanning folders',
  pipelineImportTree: 'Importing files and folders',
  pipelineImport: 'Importing documents',
  pipelineIdle: 'idle',
  pipelineReindex: 'Rebuilding index',
  pipelineParsing: 'Extracting / OCR pages',
  pipelineProcessing: '{n} active',
  pipelineEmbedding: 'Vectorizing chunks',
  pipelineVectors: '{vectors}/{chunks} indexed chunks with vectors',
  pipelineNow: 'Now',
  pipelineScanWarning: 'Scan warning',
  pipelineReindexWarning: 'Reindex warning',
  pipelineFailure: '1 failure',
  pipelineFailures: '{n} failures',
  pipelineFirstThree: 'showing the first 3',
  pipelineIncomplete: 'Index incomplete',
  pipelineRepairable: '{n} documents can be rebuilt.',
  pipelineRepairOne: '1 document can be rebuilt.',
  pipelineRequiresSync: 'A live source requires sync permission to rebuild.',
  pipelineStarting: 'Starting…',
  pipelineRebuild: 'Rebuild missing chunks',
  pipelinePauseError: 'Could not pause processing',
  pipelineResumeError: 'Could not resume processing',
  pipelineRebuildError: 'Could not rebuild index',
  pipelineConfirmError: 'No reply to the processing request. Check the current status before retrying.',
  pipelineRepairError: 'No repair confirmation. Check base progress before retrying.',
  mineruLocalOption: 'MinerU (local / self-hosted V1)',
  mineruLocalDesc: 'Files are sent only to this self-hosted address. Install the service separately; this plugin does not download models or switch to cloud automatically. Parsing powered by MinerU.',
  mineruLocalUrl: 'Service URL', mineruLocalKey: 'Service key (optional)', mineruTier: 'Parsing tier',
  mineruFlash: 'Flash · native documents / preview', mineruBasic: 'Basic · CPU OCR, tables and formulas',
  mineruStandard: 'Standard · small models + VLM', mineruAdvanced: 'Advanced · more inference compute',
  processorCheck: 'Test saved configuration', processorChecking: 'Connecting…',
  processorCheckSaved: 'Save processor changes before testing. This checks capabilities without uploading a file.',
  processorCheckSuccess: 'Connected', processingTimeout: 'Document processing timeout (ms)',
  importConcurrency: 'Import concurrency',
  importConcurrencyHint: 'How many documents a directory import parses, chunks and embeds at once (1–8, default 2). Concurrency only overlaps independent documents: each document keeps its own generation record and chunk writes, one failed file never aborts the others, and cancelling stops scheduling new files.',
  structuredChunking: 'Structure-aware chunking', structuredChunkingHint: 'Preserve tables, formulas and captions in structured documents; ordinary text keeps its existing chunking behavior.',
  processingInfo: 'Parsing provenance', processingComplete: 'Complete', processingPartial: 'Partially parsed', processingUnknown: 'Completeness unknown',
  processingReused: 'Existing evidence reused', reparseDocument: 'Reparse source', rechunkDocument: 'Rechunk saved parsing result',
  evidence: 'Structured evidence', evidenceEmpty: 'No structured evidence is available for this document.', evidenceNext: 'Continue reading',
  evidenceBack: 'Previous excerpt', evidenceRetry: 'Reload',
  mineruDeployTitle: 'MinerU local parsing · Deployment preflight',
  mineruDownloadSource: 'Model download source',
  mineruPythonSource: 'Python package index', mineruPythonSourceHint: 'Used only by the isolated MinerU environment. Defaults to official PyPI. Save and rerun preflight after changing it.', mineruSaveSource: 'Save package source',
  mineruCurrentInstall: 'Currently verified installation',
  mineruPhaseAbsent: 'Not deployed', mineruPhaseEnvironment: 'Preparing isolated environment', mineruPhaseProbe: 'Parsing test PDF', mineruPhaseReady: 'Parse self-test passed', mineruPhaseInterrupted: 'Previous task interrupted; run preflight',
  mineruServiceRunning: 'Service running', mineruServiceStarting: 'Service starting', mineruServiceStopping: 'Service stopping', mineruServiceError: 'Service error', mineruServiceStopped: 'Service stopped',
  mineruCancelTask: 'Cancel task', mineruStart: 'Start service', mineruStop: 'Stop service', mineruUse: 'Use as global default parser', mineruApplied: 'Global default updated. Existing per-base overrides still take precedence.',
  mineruExternalCopy: 'External models are copied into managed storage; the source stays read-only. Reusing downloads still requires disk space for the copy.',
  mineruPrepare: 'Prepare local MinerU', mineruNotNow: 'Not now', mineruConfirm: 'Confirm installation and download',
  pythonDetect: 'Rescan environments', pythonPath: 'Python executable path', pythonVerify: 'Verify and remember', pythonChoose: 'Choose a detected interpreter', pythonEligible: 'Eligible to attempt setup', pythonMissing: 'No eligible environment found. Enter a Python executable path and verify it.', pythonLimited: 'Discovery reached its limit. Specify other environments manually.', pythonHint: 'Detection does not install software. Requires stable 64-bit CPython 3.10–3.14 with venv and ensurepip. Eligibility does not verify MinerU dependencies or parsing.', pythonStages: 'Deployment validation', pythonRemembered: 'Remembered path', pythonRefreshHint: 'Restored from browser settings. Rescan before deployment to confirm the interpreter is still available.', pythonManualHint: 'For example: C:\\Python313\\python.exe or /usr/bin/python3.', pythonOtherDetected: 'Other detected environments', pythonDetectedDetails: 'Detected Python details', pythonSource: 'Source', pythonVersion: 'Version', pythonArchitecture: 'Architecture', pythonStepInterpreter: 'Interpreter', pythonStepEnvironment: 'Isolated environment', pythonStepDependencies: 'Dependencies', pythonStepInference: 'Real parsing', pythonReasonProbe: 'Could not start interpreter or read its details', pythonReasonVersion: 'Python 3.10–3.14 required', pythonReasonImplementation: 'CPython only', pythonReasonArchitecture: '64-bit Python required', pythonReasonPrerelease: 'Stable release required', pythonReasonThreaded: 'Free-threaded builds are not supported', pythonReasonVenv: 'venv module is missing', pythonReasonPip: 'ensurepip module is missing',
  mineruManagedPreview: 'Experimental managed deployment: Basic / ONNX only. Creates an isolated environment from the selected Python without modifying existing environments. Real-model and cross-platform acceptance are pending. Use an external service for Standard/Advanced.',
  mineruConfirmPreparation: 'Creates an isolated Python environment in the chosen directory, installs MinerU 4.0.6 and dependencies from PyPI, downloads pinned models from Hugging Face, and parses a public test PDF. Total runtime size is unknown; allow additional disk space. Confirm acceptance of upstream software and model licenses. Existing parser settings will not switch automatically.',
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
  panelNeedsRead: 'You are signed in. Opening the Knowledge panel requires read permission. Contact your administrator.',
  authLoading: 'Checking sign-in status…',
  signIn: 'Sign in',
  signOut: 'Sign out',
  username: 'Domain account',
  password: 'Password',
  setAdminPassword: 'Set admin password',
  adminPasswordHint: 'At least 10 characters. The password is stored locally as a scrypt hash and is never sent to a model.',
  setupToken: 'First-run setup token',
  setupTokenHint: 'First-run setup requires the one-time token printed in the service log.',
  signInHintSetup: 'First run: set the administrator password for this knowledge library.',
  signInHintLocal: 'Enter the administrator password to continue.',
  signInHintAd: 'Sign in with your domain account. Each document is checked with your own Kerberos ticket.',
  adSignInHint: 'Requires Samba/Kerberos. Sessions are cleared when the server restarts.',
  signInFailed: 'Sign-in failed',
  shared: 'Shared',
  availableToEveryone: 'Available to everyone',
  sharedHint: 'Any signed-in reader can search this base without a per-file SMB check.',
  sourceKind: 'Source type',
  sourceInternal: 'Regular (files / text / web)',
  sourceSharePoint: 'SharePoint / OneDrive (Microsoft Graph)',
  sharePointTarget: 'Site URL, OneDrive account, or drive id',
  sharePointTargetHint: 'For example https://contoso.sharepoint.com/sites/HR, alice@contoso.com, or b!driveId. Graph resolves the site and default drive when the base is created.',
  sharePointConnection: 'Microsoft Graph app credentials (admin)',
  sharePointConnectionHint: 'App-only client-credentials flow. The app needs Sites.Read.All (or Sites.Selected) application permission with admin consent.',
  sharePointTenantId: 'Tenant id',
  sharePointClientId: 'Client id',
  sharePointClientSecret: 'Client secret',
  sharePointSecretSaved: 'A secret is already saved; leave blank to keep it.',
  sharePointBaseUrl: 'Graph root (optional)',
  sharePointTokenUrl: 'Token endpoint (optional)',
  sharePointSaveScope: 'Create saves connection changes for all Graph libraries first. Those changes persist even if library creation fails.',
  sharePointSettingsSaved: 'Global Graph connection settings saved',
  syncNow: 'Sync',
  syncRunning: 'Syncing…',
  sharePointPending: '{count} pending retry', sharePointReplay: 'Changes need replay. Retry total unknown.',
  sharePointNeverSynced: 'Never synced',
  sharePointLastSync: 'Last sync',
  sharePointSyncSummary: '{created} created, {updated} updated, {deleted} deleted, {failed} failed',
  sharePointSyncFailed: 'Sync failed',
  sharePointSyncPartial: 'Sync incomplete. Run sync again',
  sharePointSyncReturned: 'Sync pass ended. Ask an administrator for details.',
  sharePointSource: 'Graph drive',
  oneDriveFolder: 'OneDrive folder',
  oneDriveConnect: 'Connect OneDrive',
  oneDriveAuthorize: 'Sign in to Microsoft',
  oneDriveWaiting: 'Waiting for Microsoft authorization',
  oneDrivePath: 'Folder path (e.g. Demo/Aster)',
  oneDrivePreview: 'Preview folder',
  oneDriveConfirm: 'Confirm this folder',
  oneDriveSync: 'Sync folder',
  oneDriveSyncing: 'Syncing OneDrive',
  oneDriveDisconnect: 'Disconnect',
  oneDrivePersonal: 'Personal Microsoft account',
  oneDriveBusiness: 'Work or school account',
  oneDriveCreated: 'added',
  oneDriveUpdated: 'updated',
  oneDriveUnchanged: 'unchanged',
  oneDriveRemoved: 'removed',
  oneDriveSkipped: 'skipped',
  oneDriveFailed: 'failed',
  sharePointStatus: 'Sync status',
  newBase: 'New base',
  baseName: 'Name',
  baseDescription: 'Description',
  create: 'Create',
  cancel: 'Cancel',
  save: 'Save',
  delete: 'Delete',
  rename: 'Rename',
  renameDoc: 'Rename document',
  documentTitle: 'Document title',
  modelQwenDescription: '1024 dimensions · Chinese retrieval · last-token pooling',
  modelBgeZhDescription: '512 dimensions · Chinese retrieval · CLS pooling',
  modelBgeEnDescription: '384 dimensions · English retrieval · CLS pooling',
  modelGteDescription: '384 dimensions · mean pooling',
  modelE5Description: '384 dimensions · multilingual · mean pooling',
  modelRerankDescription: 'Bilingual cross-encoder · sigmoid scoring · about 280 MB',
  modelCustomDescription: 'Custom local reranker · compatibility check required',
  modelNeedsValidation: 'Downloaded. Run a compatibility check before use.',
  embeddingNeedsValidation: 'Downloaded. Waiting for the local runtime check.',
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
  noDocsHint: 'Paste text, upload files, or import a URL to get started',
  baseSettings: 'Base settings',
  editBase: 'Edit base',
  confirmDeleteDoc: 'Delete this document and all its chunks?',
  uploaded: 'imported',
  uploadAccepted: 'files accepted for processing',
  importFailed: 'import failed',
  tooManyFiles: 'At most {count} files per selection; split the import',
  listEndReached: 'End of list',
  unsupportedFilesSkipped: '{count} unsupported file(s) skipped',
  folderFileUnconfirmed: 'Upload unconfirmed for {name}. Files left unsent: {count}. Check the document list before retrying.',
  folderUnconfirmed: 'files not submitted. Check whether the folder was created before retrying.',
  folderRefreshFailed: 'Could not refresh the list. Check submitted files before retrying.',
  folderPaused: 'files waiting. Resume processing, then continue this folder.',
  continueFolder: 'Continue folder upload',
  existingFilesKept: 'existing files kept',
  uploadPaused: 'files not submitted because processing paused. Resume and select those files again.',
  uploadUnconfirmed: 'files unconfirmed or not sent. Check the list before retrying.',
  fileTooLarge: 'Skipped "{name}" because it exceeds the 90 MiB browser limit. Use a server path for larger files.',
  noSupportedFiles: 'No supported files in the selection (hidden files and unsupported formats are skipped)',
  emptyFilesSkipped: 'Skipped {count} empty file(s)',
  skippedFiles: 'Skipped {count} unsupported files',
  bulkReindexRequiresSync: 'skipped {count} requiring sync permission',
  taskOverlap: 'A selected item or one of its files is already processing. No new work started. Try again when it finishes.',
  bulkLimit: 'Select up to {count} items per batch. Each folder counts as one item.',
  bulkReindexSkipped: 'skipped {count} in progress',
  bulkReindexNone: 'All selected documents are still processing — try again later',
  dragToUpload: 'Drop to upload',
  pdfTooLarge: 'This PDF exceeds the 100 MiB preview limit.',
  pdfDownload: 'Download original PDF',
  pdfPreviewFailed: 'Failed to load PDF preview',
  ocrTitle: 'OvisOCR3 OCR',
  ocrDesc: 'The tuned OvisOCR3 pipeline converts scanned PDFs to page-anchored Markdown. This plugin can install a pinned, hash-verified release; an existing legacy install is detected and never modified.',
  ocrDownload: 'Download OCR models',
  ocrRemove: 'Remove OCR models',
  ocrInstall: 'Install OCR pipeline',
  ocrRemovePartial: 'Remove incomplete OCR installation',
  ocrRemovePipeline: 'Remove OCR pipeline',
  ocrConfirmRemove: 'Click again to confirm removal',
  ocrStateIdle: 'Not installed',
  ocrStateDownloading: 'Downloading',
  ocrStateVerifying: 'Verifying',
  ocrStateInstalling: 'Installing', ocrStateFinalizing: 'Finalizing installation',
  ocrStateReady: 'Ready',
  ocrStateDetected: 'Detected',
  ocrStateError: 'Install failed',
  ocrLegacyDetectedHint: 'An existing legacy install is detected. The managed installer never overwrites or removes it, so no install button is shown.',
  ocrInstallDir: 'Install directory',
  ocrInstallUnsupported: 'Managed installation requires Linux x86-64.',
  ocrInstallDirHint: 'Leave empty for <DSH_HOME>/storages/knowledge-ocr3/ocr3. Installation downloads about 1.7 GB of pinned model data and creates a private Python environment; the legacy install is never touched.',
  processorBuiltinDesc: 'Built-in processor: parses every supported format locally; scanned PDFs are OCRed by OvisOCR3 (install the pinned pipeline in Settings)',
  processorMineruDesc: 'PDFs are uploaded to the configured MinerU cloud service. Failures may fall back to local parsing with a recorded warning. Get an API key at mineru.net.',
  perBaseHint: 'Leave empty to use global settings',
  scopeBase: 'This base',
  scopeGlobal: 'Global defaults',
  inheritApiKey: 'Use global API key',
  inheritPending: 'Will use global key on save',
  scopeBaseHint: 'Untouched settings keep their current behavior. Matching a text field to the global default clears its override. Edited numbers and switches stay set for this base. Recall tests use this base.',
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
  searchPlaceholder: 'Enter test query...',
  searchButton: 'Search',
  searchMode: 'Search mode',
  modeAuto: 'Auto',
  modeHybrid: 'Hybrid (BM25 + vector)',
  modeVector: 'Vector',
  modeLexical: 'Lexical',
  searchModeHint: 'Auto picks the lanes available for this index; Vector needs an embedding model and a vector index; Lexical uses BM25 only.',
  threshold: 'Similarity Threshold',
  settings: 'Settings',
  usageStatus: 'Status',
  usageLimit: 'Limit',
  usageActions: 'Actions',
  usageActive: 'Active',
  usageDisabled: 'Disabled',
  usageEnable: 'Enable',
  usageDisable: 'Disable',
  usageSignIns: 'Recent sign-ins',
  usageSignedIn: 'signed in',
  usageFailed: 'failed',
  usageService: 'Service searches',
  usageReadOnly: 'Read only',
  usage: 'Usage', usageHint: 'Search metering and estimated storage per user. Visible to administrators only.',
  usageResearch: 'Deep research runs', usageResearchers: 'Research users', usageUnknownResearch: 'Unattributed runs',
  usageLastResearch: 'Last completed', usageResearchHint: 'Each completed investigation uses one credit. Partial and canceled runs use none.',
  workHistory: 'View research runs', workStarted: 'Started', workSteps: 'Steps reserved', workCredits: 'Credits', workTotal: 'Measured tokens',
  workOlder: 'Older runs', workNewer: 'Newer runs', workComplete: 'Complete', workPartial: 'Partial', workCancelled: 'Canceled', workUnavailable: 'Unavailable',
  workMinutes: 'Total min', workCredit: 'Min/credit', workToken: 'Min/token', workQueue: 'Queued min', workBusy: 'Est. inference min',
  workCalls: 'Metered/calls', workInput: 'Input tokens', workOutput: 'Output tokens', workOutcomes: 'Complete / partial / canceled / failed', workRate: 'Output tokens/s',
  workHint: 'Timed index jobs include all work from confirmation to finish. Minutes per credit use completed jobs only. Token rates use fully metered jobs. Inference time excludes known queue delays and estimates GPU time.',
  usageUsers: 'Users', usageSearches: 'Searches', usageTokens: 'Tokens', usageStorageGb: 'Storage (GB)', usageAvgLatency: 'Avg latency',
  usageUser: 'User', usageLastSeen: 'Last seen', usageStorageShare: 'Storage share', usageActivityByUser: 'Searches / tokens by user',
  usageDailySearches: 'Daily searches (last 30 days)', usageEmpty: 'No usage recorded yet.', usageLoading: 'Loading usage…',
  usageLoadFailed: 'Usage data could not be loaded.', usageNoSearches: 'No searches recorded in this period.', usageNoStorage: 'No storage recorded yet.', usageOther: 'Other',
  usageQuotaScope: 'Quota applies to uploads and non-admin server-path imports. SharePoint/OneDrive syncs are driven by an administrator-configured source and are exempt (their delta size is known only while syncing).',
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
  mmrDiversity: 'MMR relevance weight (0=off, 1=no duplicate penalty)',
  rrfVectorWeight: 'Vector fusion weight',
  rrfVectorWeightHint: 'Relative weight of the vector lane in hybrid fusion (0.1–5, 1=balanced; raise for semantic questions)',
  siblingChunks: 'Context stitching',
  siblingChunksHint: 'Neighbouring chunks (±) attached to each hit (0–3, 0=off; gives answers the full paragraph)',
  batchSize: 'Embedding batch size',
  embeddingBatchHint: 'The pool distributes up to 128 passages per dispatch. Each device runs its own batches. A single local worker takes up to eight and can reduce the batch under memory pressure. Remote batch-limit errors halve the request. Changing this setting requires no rebuild.',
  embeddingEffectiveBatch: 'Single worker / pool dispatch limits',
  localEmbeddingCpuReserve: 'CPU cores to reserve',
  localEmbeddingCpuReserveHint: 'Automatic CPU sizing for local models sets aside this many cores for other tasks (0–64, default 4). Manual thread settings stay unchanged.',
  localEmbeddingCpuReserveInvalid: 'Enter a whole number from 0 to 64.',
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
  directoryScanRunning: 'Scanning directory',
  directoryScanSynced: 'Directory synced',
  directoryScanPartial: 'Partially synced. Ask an administrator for details.',
  directoryScanProgress: 'Entries scanned',
  pdfFormatUnknown: 'The PDF format could not be recognized. Download the original file to inspect it.',
  directoryScanReconnecting: 'Reconnecting to check scan progress',
  directoryScanUnconfirmed: 'No completion record for this scan. Check the source before retrying.',
  fileBind: 'Bind disk file',
  directoryBind: 'Bind disk directory',
  directoryUnboundHint: 'Uploads are file copies. Bind an absolute server path to sync additions, edits and deletions.',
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
  statsTokens: '~tokens',
  statsDims: 'vector dims',
  dimensionProbeFailed: 'Embedding probe failed',
  dimensionProbing: 'Probing…',
  embedded: 'embedded',
  notEmbedded: 'not embedded',
  noBases: 'No knowledge bases',
  selectBase: 'Select a knowledge base',
  defaultBase: 'Default base',
  setDefaultBase: 'Set as default base',
  defaultBaseSet: 'Set as the default base',
  autoBaseCreated: 'Created knowledge base “{name}”',
  settingsRefreshFailed: 'Settings saved. Some displayed values may be stale. Reload the page to refresh them.',
  dropToCreateBase: 'Drop a file to create a knowledge base and import it',
  noDocuments: 'No data sources',
  docCount: ' docs',
  chunkCount: ' chunks',
  tabDir: 'Directory',
  operationUnconfirmed: 'Could not confirm completion. Check progress and the document list before retrying.',
  pathImportUnconfirmed: 'Path import unconfirmed. It may still be running. Check progress and the document list before retrying.',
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
  rerankBaseUrl: 'Rerank base URL',
  rerankApiKey: 'Rerank API key (optional)',
  rerankHint: 'Model used to rerank initial retrieval results and improve final chunk relevance.',
  modelLabel: 'Model',
  elapsed: 'latency',
  reranked: 'reranked',
  recallTest: 'Recall Test',
  addSource: 'Add Data Source',
  docProcessing: 'File Processing',
  docProcessingHint: 'Document preprocessing runs automatically during document import. Choosing the right provider can improve document parsing quality.',
  processorBuiltin: 'Built-in parser (PDF / DOCX / PPTX / XLSX / EPUB / HTML / text)',
  smartChunk: 'Smart Chunking',
  smartChunkHint: 'Automatically split along Markdown structure (headings, code blocks, paragraphs) and keep code blocks together when they fit the chunk size. Oversized blocks are split. Turn off to split purely by the separator.',
  semanticChunk: 'Semantic chunking',
  semanticChunkHint: 'Embed paragraphs and merge adjacent similar ones (needs an embedding provider; off = heading/paragraph chunking)',
  semanticChunkThreshold: 'Merge threshold',
  semanticChunkThresholdHint: 'Start a new chunk when adjacent segments fall below this cosine (default 0.75); higher = smaller, more focused chunks',
  chunkTokenLimit: 'Chunk token limit',
  chunkTokenLimitHint: 'Chunks above this token count split further at sentence/comma/space boundaries (0 = off); set within your local model\'s context window',
  conflictStrategy: 'Same-name conflict',
  conflictStrategyHint: 'When an imported file matches an existing name: rename (auto _1 suffix) / replace / keep existing and skip the upload',
  conflictRename: 'Rename (auto _1 suffix)',
  conflictReplace: 'Replace the old file',
  conflictKeep: 'Keep existing and skip upload',
  urlRefreshHours: 'URL auto-refresh (hours)',
  urlRefreshHoursHint: 'URL documents older than this are re-fetched and re-indexed hourly (0 = off)',
  resumeInterrupted: 'Resume interrupted imports on restart',
  resumeInterruptedHint: 'When off, imports interrupted by a shutdown are marked failed instead of auto re-embedding (Cherry Studio behavior)',
  autoRetrieve: 'Auto-retrieve (pre-search user messages and inject relevant background)',
  injectUsagePrompt: 'Available knowledge-base prompt',
  injectUsagePromptHint: 'Lists base names on each request; turning it off keeps tools and auto-retrieval available',
  collapseWorking: 'Collapse working details',
  collapseWorkingHint: 'Collapse context injections, thinking and tool calls into one non-expandable Working row when enabled.',
  showWorkingDetails: 'Show working details',
  hideWorkingDetails: 'Hide working details',
  autoRetrieveHint: 'When on, the model automatically uses knowledge-base content for factual questions without an explicit "knowledge base" mention; when off, only on-demand calls (knowledge_search tool + explicit requests)',
  autoRetrieveMode: 'Automatic retrieval',
  autoRetrieveModeHint: 'Search on each message, stop after the first successful addition of sources per agent, or search only when the model calls knowledge_search. A search with no results does not count.',
  autoRetrieveEvery: 'Every message',
  autoRetrieveFirst: 'First successful retrieval per agent',
  autoRetrieveManual: 'Manual (model-requested)',
  researchPlacement: 'Deep research',
  researchPlacementHint: 'The indexing server can keep working after you leave. Harness uses the current chat model and pauses research when the last viewer leaves.',
  researchIndexer: 'Indexing server',
  researchHarness: 'Harness',
  researchDisconnect: 'Pause after (seconds)',
  researchDisconnectHint: 'Allow 0–300 seconds for the last viewer to reconnect. Reopen the chat to resume within the five-minute deadline.',
  acknowledgeFirst: 'Acknowledge before searching',
  acknowledgeFirstHint: 'Ask the model to say what it understood and that it will look into it before searching.',
  autoRetrieveCitation: 'Ask the model to cite auto-retrieve source labels',
  autoRetrieveCitationHint: 'Off keeps the injected evidence and the untrusted-content boundary, but drops the instruction to print [source: …] labels; the labels remain in the injected text',
  autoRetrieveWeight: 'Auto-retrieve weight (matches per base, 0 = excluded)',
  autoRetrieveWeightHint: 'Maximum matches from this base per automatic retrieval (0–5, default 3). Each match may include neighboring passages. Set to 0 to exclude this base.',
  localWorkerIdleTimeoutMs: 'Local-model worker idle timeout (ms, 0 = keep models hot)',
  localWorkerIdleTimeoutMsHint: 'Unload the ONNX indexing and reranking models after this idle period. Set 0 to keep them loaded. Query and multi-device workers stay loaded independently. Use Pause all to release them.',
  imageCaptionHint: 'Image/table captioning (optional): a vision model describes embedded PDF figures so charts become searchable',
  imageCaptionOff: 'Off',
  imageCaptionOpenAI: 'OpenAI-compatible vision model',
  imageCaptionOllama: 'Ollama local vision model',
  cacheDirTitle: 'Local model cache directory',
  cacheDirHint: 'Embedding and reranking models use this directory. Use ~ for your home folder or leave blank for the default. OCR has its own installation directory. To move existing files, choose “Migrate models here” before saving the new path.',
  cacheDirBrowse: 'Pick folder',
  cacheDirMigrating: 'Moving models…',
  cacheDirBusy: 'Wait for indexing, model downloads, validation and other cache operations to finish, then try again.',
  cacheDirOverlap: 'Choose a location that keeps both model caches separate from the managed MinerU folder.',
  cacheDirMigrate: 'Migrate models here',
  cacheDirOpen: 'Open folder',
  cacheDirSaved: 'Cache directory changed. Existing files remain in the previous directory.',
  cacheDirMigrateNone: 'Already using {to} for the model cache.',
  cacheDirSwitched: 'Model cache switched to {to}. The old cache had no model files to move.',
  ollamaTitle: 'Ollama models',
  ollamaDesc: 'Pull models through the Ollama API (embeddings, VLMs); pulled models are selectable in the base settings (provider: Ollama). Requires Ollama to be installed and running: https://ollama.com/download',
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
  thresholdHint: 'Higher values filter out more results. Applies to reranked scores and vector-only similarity, including when Auto or Hybrid falls back to vectors. Raw keyword and hybrid scores are unaffected.',
  embeddingInheritedWarning: 'Rebuilding creates a copy. The original still inherits global settings. Use the API to set its current encoder explicitly, or retire the original after verifying the copy.',
  providerLocal: 'Local model',
  localModelHint: 'Isolated child-process inference (transformers.js), loaded on demand; first use downloads the weights. Model = Hugging Face repo id, default onnx-community/Qwen3-Embedding-0.6B-ONNX',
  noLocalModelsReady: 'No downloaded local models — download one in Settings → Local Models',
  noOllamaModels: 'No installed Ollama models — pull one in Settings → Local Models',
  selectModelPlaceholder: 'Select a model',
  ollamaUnreachable: 'Cannot reach Ollama (check the address or whether it is running)',
  embeddingSwitchWarning: 'Use Rebuild base to change the embedding provider, model or endpoint for a library with existing vectors.',
  embeddingBusy: 'Wait for indexing to finish before enabling embeddings.',
  embeddingSourceMissing: 'Restore missing source documents before enabling embeddings.',
  staleModelSuffix: ' (not installed)',
  localModelStatusLabel: 'Local embedding model',
  goToSettings: 'Settings',
  localModelDownloadingTitle: 'Downloading the local embedding model',
  localModelNotReadyTitle: 'Local embedding model not ready',
  localModelNotReadyHint: 'Until it is ready, imports are keyword-searchable only. Download or check the local model.',
  localModelErrorTitle: 'Local embedding model failed to load',
  openFolder: 'Open',
  conflictDialogTitle: 'Same-name files',
  conflictDialogMessage: 'Conflicting names in your selection or the destination folder ({count}). Choose how to handle them.',
  conflictKeepAll: 'Rename all (keep both)',
  conflictReplaceAll: 'Replace existing',
  conflictSkipped: 'existing files kept',
  localModelReady: 'Local model ready',
  localModelDownloading: 'Downloading model',
  localModelError: 'Model load failed',
  modelAccessRequired: 'This panel requires model management permission or both read and settings permissions.',
  localModelsNav: 'Local Models',
  localModelsTitle: 'Local Models',
  localModelsDesc: 'Download, validate, and manage local embedding and rerank models. Only healthy rerankers appear in base settings.',
  localModelDownload: 'Download',
  localModelRetry: 'Retry',
  localModelRemove: 'Remove',
  localModelCancel: 'Cancel',
  customRerankTitle: 'Advanced: add a custom local reranker',
  customRerankHint: 'Experimental: only Hugging Face ONNX sequence-classification models that need no remote custom code and return one logit are supported.',
  customRerankAccept: 'I understand custom models are experimental and agree to run a local compatibility check after download',
  customRerankAdd: 'Add and validate',
  officialSupport: 'Official support',
  experimentalSupport: 'Experimental',
  rerankRevalidate: 'Revalidate',
  rerankValidating: 'Validating compatibility',
  rerankCandidates: 'Rerank candidate limit',
  rerankCandidatesHint: 'For search reranking, 0 keeps all candidates. A positive limit always allows at least the requested number of results.',
  localRerankTimeoutMs: 'Local rerank timeout (ms)',
  localRerankTimeoutHint: 'Includes queue wait. On timeout, retrieval order is preserved and the stuck rerank process is isolated.',
  hfMirror: 'Hugging Face mirror',
  hfMirrorHint: 'When huggingface.co is unreachable, set a mirror (e.g. https://hf-mirror.com); takes effect immediately. Empty = official hub or the HF_ENDPOINT env var.',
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
  recallScoreKind: 'Scoring',
  recallFailed: 'No search completed successfully.',
  recallNotRun: 'No search ran.',
  recallRerankSkipped: 'Reranking was skipped.',
  recallRerankFailed: 'Reranking failed.',
  rerank_model_not_downloaded: 'The reranking model has not been downloaded.',
  rerank_model_checking: 'The model is downloading or being checked. Try again shortly.',
  rerank_model_unhealthy: 'The model failed its health check. Run the self-test again.',
  rerank_unsupported_model: 'The configured model is unsupported.',
  rerank_timeout: 'The time limit expired.',
  rerank_invalid_response: 'The reranker returned invalid scores.',
  rerank_runtime_error: 'The model encountered a runtime error.',
  rerank_process_crash: 'The reranking process stopped unexpectedly.',
  rerank_circuit_open: 'Repeated failures paused reranking. Try again later.',
  rerank_busy: 'The reranking queue is busy. Try again shortly.',
  rerank_provider_error: 'The reranking service could not complete the request.',
  recallIncomplete: 'Some or all searches failed',
  recallTopScore: 'Top',
  recallRelevance: 'Score',
  recallCopy: 'Copy citation',
  recallCopyManually: 'Clipboard unavailable. Select and copy the citation below.',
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
  selectAll: 'Select all',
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
  syncQuotaStopped: 'Quota reached. Some folders may remain unscanned.', syncUnstarted: 'Files not started (at least) · {count}',
  syncFailed: 'Failed',
  syncNoChanges: 'No changes detected',
  statusPollFailed: 'Status refresh failed',
  rerankLastValidated: 'Last validated: ',
  noLocalModels: 'No local models yet',
  noIndexedChunks: 'This document has no searchable passages.',
  chunksUnavailable: 'Could not load the indexed passages. Reopen the document to try again.',
  lexicalOnly: 'Lexical only',
  lexicalOnlyHint: 'No embedding model configured — search is lexical only. Use the Settings button (top right) to configure an embedding model and enable semantic retrieval.',
  embeddingNotConfigured: 'This base has no embedding configured, so search is lexical only. Open Settings to pick an embedding model (OpenAI / Ollama / local), save, then reindex to enable semantic recall.',
  exportCleanup: 'Archive saved. Check for pending temporary files on the next startup.', exportReconnect: 'Check export status',
  exportDisconnected: 'The export may still be running. Check its status after reconnecting. Save both IDs before closing.',
  exportFinishing: 'Finalizing export. Cancellation is closed', exportCancelled: 'Export canceled. No archive was saved.',
  exportBase: 'Export base', exportFolder: 'Absolute path to an existing folder on the indexing server',
  exportHint: 'Processing pauses across all bases while the indexer writes an unencrypted .tar.7z file. Choose a private folder. Processing returns to its previous state afterward.',
  exportSize: 'Estimated before compression, excluding extra OCR assets', exportExternal: 'External originals included as references only',
  exportingBase: 'Exporting', exportResume: 'Export saved. Automatic resume failed. Check the workers and resume processing manually.', exportIncomplete: 'Unfinished items',
  rebuildBase: 'Rebuild base',
  encoderChanged: 'The local model files changed. Keyword search is available.',
  encoderUnverified: 'The local model has not been verified. Keyword search is available.',
  rebuildHint: 'The embedding model has changed; existing vectors no longer match. Rebuild the base to regenerate vectors.',
  previewTruncated: 'Content too large; showing the first {count} characters.',
  incompleteChunkIndex: 'The chunk index is incomplete. Reindex this document to restore missing passages.',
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
  statusInterrupted: 'Interrupted',
  noActiveProcessing: 'No active processing to cancel',
  errorInterrupted: 'Import was interrupted by a shutdown — reindex to resume',
  errorDimensionMismatch: 'Embedding dimension mismatch (model switched?) — rebuild the base with the new model',
  errorParseFailed: 'Document parse failed',
  errorEmbeddingProvider: 'Embedding provider/model call failed',
  statusImporting: 'Importing',
  rebuildSubmitted: 'Rebuild submitted. Closing the panel will not cancel it.',
  restoreHint: 'A new base will be created and all documents re-indexed. You can choose a different embedding model. Re-enable and approve scheduled folder sync on the copy before switching over.',
  restoreKeepModel: 'Keep the source base config',
  restoreKeepConnection: 'Keep the source connection',
  restoreConnectionHint: 'Leave a field blank to use the global setting for the new copy.',
  modelId: 'Model ID',
  baseUrlLabel: 'API base URL',
  apiKeyLabel: 'API key',
  loadMore: 'Load more',
  kbInvocation: 'Knowledge base',
  kbOn: 'on',
  kbOff: 'off',
  personalNotices: 'Notifications', emptyNotices: 'No notifications',
  kbNoVisibleSelection: 'Selected bases unavailable',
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
