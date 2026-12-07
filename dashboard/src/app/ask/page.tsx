'use client'

import { AskChat } from '@/components/ask-chat'
import { RememberBox } from '@/components/remember-box'

export default function AskPage() {
  return (
    <div style={{ maxWidth: '760px' }}>
      <h1 style={{ marginTop: 0 }}>Ask</h1>
      <p style={{ opacity: 0.65, fontSize: '0.9rem', marginBottom: '1.25rem' }}>
        One question, every running brain. Answers come back with where they came from, and the
        state line the ask surface carries.
      </p>
      <AskChat />

      <section style={{ marginTop: '2rem' }} aria-labelledby="remember-heading">
        <h2 id="remember-heading" style={{ fontSize: '1.05rem' }}>
          Tell a brain to remember something
        </h2>
        <RememberBox />
      </section>
    </div>
  )
}
