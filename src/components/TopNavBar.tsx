import React from 'react';
import { Scale, SlidersHorizontal } from 'lucide-react';
import { OllamaHealthStatus } from '../types/clerk.ts';

interface TopNavBarProps {
  totalCases: number;
  totalChunks: number;
  phraseMatchBoostEnabled: boolean;
  onTogglePhraseMatchBoost: () => void;
  extractiveOnly: boolean;
  onToggleExtractiveOnly: () => void;
  onOpenContractModal: () => void;
  ollamaHealth: OllamaHealthStatus | null;
  doclingConnected: boolean;
}

export const TopNavBar: React.FC<TopNavBarProps> = ({
  totalCases,
  totalChunks,
  phraseMatchBoostEnabled,
  onTogglePhraseMatchBoost,
  extractiveOnly,
  onToggleExtractiveOnly,
  onOpenContractModal,
  ollamaHealth,
  doclingConnected,
}) => {
  return (
    <header className="print-hide h-[62px] bg-[#FDFBF8] border-b border-[#493628]/18 px-6 flex items-center justify-between shrink-0 z-20 select-none">
      {/* Brand Title Zone */}
      <div className="flex items-center gap-2.5 whitespace-nowrap shrink-0">
        <Scale className="w-5 h-5 text-[#AB886D] stroke-[2]" />
        <span className="font-serif-editorial font-bold text-[19px] tracking-[-0.02em] text-[#342219]">
          Legal Retrieval Assistant
        </span>
        <span className="hidden sm:inline-block text-[#AB886D] font-serif-editorial font-semibold text-sm ml-1">
          § CLERK
        </span>
      </div>

      {/* Right Status & Diagnostics Zone */}
      <div className="flex items-center gap-3 shrink-0">
        {/* Active Cases Counter */}
        <button
          type="button"
          onClick={onOpenContractModal}
          title="Inspect the local index and verification contract"
          className="hidden md:flex items-center gap-2 px-2.5 py-1 rounded border border-[#493628]/15 bg-[#F1EEE9]/70 hover:bg-[#E4E0E1] transition-colors text-[#493628] font-mono-tech text-[10px] font-medium uppercase tracking-[0.08em] cursor-pointer whitespace-nowrap"
        >
          <span className="w-1.5 h-1.5 rounded-full bg-[#AB886D]" />
          <span>
            {totalCases} {totalCases === 1 ? 'CASE' : 'CASES'} ACTIVE ({totalChunks} CHUNKS)
          </span>
          <SlidersHorizontal className="w-3 h-3 text-[#806C5D] ml-0.5" />
        </button>

        {/* Instant Extractive-Only Mode (Zero LLM load) */}
        <button
          type="button"
          onClick={onToggleExtractiveOnly}
          title="Bypass Ollama and return instant (~6ms) verified extractive excerpts"
          className={`hidden md:flex items-center gap-1.5 px-2.5 py-1 rounded border font-mono-tech text-[10px] font-medium uppercase tracking-[0.07em] transition-colors cursor-pointer whitespace-nowrap ${
            extractiveOnly
              ? 'bg-[#4A6741] text-[#FDFBF8] border-[#3B5234]'
              : 'bg-[#FDFBF8] text-[#806C5D] border-[#493628]/18 hover:border-[#493628]/40'
          }`}
        >
          <span>INSTANT (NO LLM): {extractiveOnly ? 'ON' : 'OFF'}</span>
        </button>

        {/* Optional phrase-match score boost */}
        <button
          type="button"
          onClick={onTogglePhraseMatchBoost}
          title="Toggle phrase-match score boost"
          className={`hidden lg:flex items-center gap-1.5 px-2.5 py-1 rounded border font-mono-tech text-[10px] font-medium uppercase tracking-[0.07em] transition-colors cursor-pointer whitespace-nowrap ${
            phraseMatchBoostEnabled
              ? 'bg-[#493628] text-[#FDFBF8] border-[#342219]'
              : 'bg-[#FDFBF8] text-[#806C5D] border-[#493628]/18 hover:border-[#493628]/40'
          }`}
        >
          <span>PHRASE BOOST: {phraseMatchBoostEnabled ? 'ON' : 'OFF'}</span>
        </button>

        {/* Live local model and OCR service health */}
        <div
          className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full border font-mono-tech text-[9px] font-semibold uppercase tracking-[0.06em] whitespace-nowrap ${
            ollamaHealth?.connected && ollamaHealth.model_available
              ? 'bg-[#EBF0E8] border-[#4A6741]/30 text-[#4A6741]'
              : 'bg-[#F7F1EB] border-[#DFAD56]/55 text-[#9B6814]'
          }`}
          title={ollamaHealth?.guidance || `Ollama at ${ollamaHealth?.base_url || '127.0.0.1:11434'}`}
        >
          <span className={`w-1.5 h-1.5 rounded-full ${
            ollamaHealth?.connected && ollamaHealth.model_available ? 'bg-[#4A6741]' : 'bg-[#DFAD56]'
          }`} />
          <span>OLLAMA {ollamaHealth?.connected ? (ollamaHealth.model_available ? 'READY' : 'NO MODEL') : 'OFFLINE'}</span>
        </div>
        <div
          className={`hidden sm:flex items-center gap-1.5 px-2.5 py-1 rounded-full border font-mono-tech text-[9px] font-semibold uppercase tracking-[0.06em] whitespace-nowrap ${
            doclingConnected
              ? 'bg-[#EBF0E8] border-[#4A6741]/30 text-[#4A6741]'
              : 'bg-[#ECEAE6] border-[#9C9995]/40 text-[#6E6B66]'
          }`}
          title={doclingConnected ? 'Local Docling OCR sidecar is reachable' : 'Docling OCR sidecar is offline'}
        >
          <span className={`w-1.5 h-1.5 rounded-full ${doclingConnected ? 'bg-[#4A6741]' : 'bg-[#9C9995]'}`} />
          <span>DOCLING {doclingConnected ? 'ONLINE' : 'OFFLINE'}</span>
        </div>
      </div>
    </header>
  );
};
