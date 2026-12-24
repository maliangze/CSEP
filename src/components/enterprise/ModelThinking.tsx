import { Brain } from 'lucide-react'

export function ModelThinking({ text }: { text: string }) {
  return <li className="ent-transcript-message">
    {text.length > 160
      ? <details className="ent-transcript-thinking"><summary><Brain size={14} aria-hidden />思考过程<span>{text.length} 字符</span></summary><p>{text}</p></details>
      : <div className="ent-transcript-thinking short"><span><Brain size={14} aria-hidden />思考过程</span><p>{text}</p></div>}
  </li>
}
