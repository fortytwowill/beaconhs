'use client'

import type { ReactNode } from 'react'
import Link from 'next/link'
import { handOffAssistantPrompt } from '@/lib/assistant/handoff'

export function AskAssistantLink({ prompt, children }: { prompt: string; children: ReactNode }) {
  return (
    // onNavigate skips new-tab clicks, which only get the prefilled composer.
    <Link
      href={`/assistant?q=${encodeURIComponent(prompt)}` as never}
      onNavigate={() => handOffAssistantPrompt(prompt)}
    >
      {children}
    </Link>
  )
}
