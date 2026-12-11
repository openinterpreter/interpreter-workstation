import React from 'react';
import type { BaseTiptapComposerRef } from '../../../agent/components/composer/BaseTiptapComposer';
import { AGENT_EMPTY_STATE_PAGE_ID } from '../../../shared/element-ids';
import { TopNoticeStack } from './new-tab/TopNoticeStack';

interface AgentEmptyStateProps {
  agentId?: string;
  onAgentSend: (text: string, options?: { workspacePath?: string | null }) => void;
  composerRef: React.RefObject<BaseTiptapComposerRef | null>;
}

export function AgentEmptyState({
  composerRef,
}: AgentEmptyStateProps) {
  return (
    <div
      className="relative pointer-events-auto"
      data-testid={AGENT_EMPTY_STATE_PAGE_ID}
    >
      <div className="mx-auto w-full max-w-[680px] px-6 empty:hidden">
        <TopNoticeStack composerRef={composerRef} />
      </div>
    </div>
  );
}
