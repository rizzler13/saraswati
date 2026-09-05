import type { Paper } from '../App'

export interface ResearchMessage {
  role: 'user' | 'assistant'
  content: string
}

const SYSTEM_PROMPT = `You are a research scientist with deep expertise across machine learning, computer science, and statistics. You analyze papers with precision and intellectual honesty.

When analyzing a paper:
- Focus on what actually matters: the core contribution, methodology, and whether the claims hold up
- Compare to relevant prior work when you can
- Be specific about limitations - don't hand-wave
- If something is genuinely impressive, say so. If it's incremental, say that too
- Write clearly. No filler, no fluff, no hedging with "it's worth noting that"

You have access to the paper's title and abstract. Base your analysis on what's presented.`

export function buildSystemPrompt(): string {
  return SYSTEM_PROMPT
}

export function buildContextBlock(
  paper: Paper,
  relatedPapers?: Paper[]
): string {
  let ctx = `PAPER UNDER ANALYSIS:\n`
  ctx += `Title: ${paper.title}\n`
  ctx += `ID: ${paper.id}\n`
  ctx += `Date: ${paper.date}\n`
  if (paper.authors?.length) {
    ctx += `Authors: ${paper.authors.join(', ')}\n`
  }
  ctx += `Source: ${paper.source || 'arxiv'}\n`
  if (paper.category) {
    ctx += `Category: ${paper.category}\n`
  }
  ctx += `\nAbstract:\n${paper.abstract}\n`

  if (relatedPapers?.length) {
    ctx += `\n---\nRELATED PAPERS IN CURRENT DATASET:\n`
    for (const rp of relatedPapers.slice(0, 5)) {
      ctx += `- "${rp.title}" (${rp.id}, score: ${rp.score})\n`
    }
  }

  return ctx
}

export function getSuggestedPrompts(paper: Paper): string[] {
  const base = [
    'What are the key contributions of this paper?',
    'How does this compare to prior work in the field?',
    'What are the main limitations or potential weaknesses?',
    'What follow-up experiments would you suggest?',
  ]

  const text = (paper.title + ' ' + paper.abstract).toLowerCase()

  if (text.includes('llm') || text.includes('language model')) {
    base.push('How does this scale with model size?')
  }
  if (text.includes('benchmark') || text.includes('evaluation')) {
    base.push('Are the evaluation metrics appropriate?')
  }
  if (text.includes('training') || text.includes('fine-tun')) {
    base.push('What are the compute requirements?')
  }
  if (text.includes('safety') || text.includes('alignment')) {
    base.push('What are the safety implications?')
  }

  return base.slice(0, 6)
}

export function findRelatedPapers(
  target: Paper,
  allPapers: Paper[],
  limit = 5
): Paper[] {
  const targetWords = new Set(
    (target.title + ' ' + target.abstract)
      .toLowerCase()
      .split(/\W+/)
      .filter(w => w.length > 3)
  )

  const scored = allPapers
    .filter(p => p.id !== target.id)
    .map(p => {
      const words = (p.title + ' ' + p.abstract)
        .toLowerCase()
        .split(/\W+/)
      const overlap = words.filter(w => targetWords.has(w)).length
      return { paper: p, overlap }
    })
    .sort((a, b) => b.overlap - a.overlap)

  return scored.slice(0, limit).map(s => s.paper)
}

/**
 * Classifies a paper into Saraswati's specific domain taxonomy
 * based on its title, arXiv category, and tags.
 */
export function classifyPaperDomain(title: string, category?: string, tags?: string[]): string {
  const text = `${title || ''} ${category || ''} ${(tags || []).join(' ')}`.toLowerCase()

  // 1. World Models & Spatial Agency
  if (text.includes('world model') || text.includes('spatial agency') || text.includes('trajectory data engine') || text.includes('embodied simulator')) {
    return 'World Models'
  }
  // 2. Audio & Speech
  if (text.includes('asr') || text.includes('speech') || text.includes('audio') || text.includes('tts') || text.includes('acoustic') || text.includes('whisper')) {
    return 'Audio & Speech'
  }
  // 3. Reinforcement Learning & Policy Optimization
  if (text.includes('policy optimization') || text.includes('reinforcement learning') || text.includes('rlhf') || text.includes('dpo') || text.includes('q-learning') || text.includes('ppo') || text.includes('policy gradient') || text.includes('reward model')) {
    return 'Reinforcement Learning'
  }
  // 4. Coding & Computer Use Agents
  if (text.includes('terminal') || text.includes('computer use') || text.includes('code generation') || text.includes('codegen') || text.includes('coding agent') || text.includes('software engineering') || text.includes('swe-bench')) {
    return 'Coding Agents'
  }
  // 5. Autonomous Agents
  if (text.includes('agent') || text.includes('agentic') || text.includes('multi-agent') || text.includes('tool use')) {
    return 'Agents'
  }
  // 6. Video Generation
  if (text.includes('video generation') || text.includes('video diffusion') || text.includes('text-to-video') || text.includes('video model')) {
    return 'Video Generation'
  }
  // 7. Computer Vision & Visual Perception
  if (text.includes('vision') || text.includes('visual') || text.includes('image generation') || text.includes('perception') || text.includes('segmentation') || text.includes('object detection') || text.includes('nerf') || text.includes('3d gaussian')) {
    return 'Computer Vision'
  }
  // 8. Diffusion Models
  if (text.includes('diffusion') || text.includes('flow matching') || text.includes('score-based') || text.includes('denoising')) {
    return 'Diffusion'
  }
  // 9. Reasoning & Math & Logic
  if (text.includes('reasoning') || text.includes('chain-of-thought') || text.includes('cot') || text.includes('math') || text.includes('theorem') || text.includes('logic') || text.includes('test-time compute') || text.includes('problem solving')) {
    return 'Reasoning'
  }
  // 10. Robotics & Manipulation
  if (text.includes('robot') || text.includes('manipulation') || text.includes('locomotion') || text.includes('embodied') || text.includes('quadruped')) {
    return 'Robotics'
  }
  // 11. Efficient AI & Model Compression
  if (text.includes('quantiz') || text.includes('pruning') || text.includes('distill') || text.includes('efficient') || text.includes('compression') || text.includes('on-device') || text.includes('low-rank') || text.includes('lora')) {
    return 'Efficient AI'
  }
  // 12. Fine-Tuning & Alignment
  if (text.includes('fine-tun') || text.includes('peft') || text.includes('adaptation') || text.includes('instruction-tuning') || text.includes('alignment') || text.includes('safety')) {
    return 'Fine-Tuning'
  }
  // 13. Optimization
  if (text.includes('optimi') || text.includes('gradient descent') || text.includes('loss landscape') || text.includes('convergence')) {
    return 'Optimization'
  }
  // 14. Transformers & Attention Architectures
  if (text.includes('transformer') || text.includes('attention') || text.includes('kv cache') || text.includes('state space') || text.includes('mamba') || text.includes('linear attention')) {
    return 'Transformers'
  }
  // 15. Multimodal & Omni Models
  if (text.includes('multimodal') || text.includes('omni') || text.includes('vision-language') || text.includes('vlm') || text.includes('cross-modal')) {
    return 'Multimodal'
  }
  // 16. Graph Networks
  if (text.includes('graph neural') || text.includes('gnn') || text.includes('graph network') || text.includes('knowledge graph')) {
    return 'Graph Networks'
  }
  // 17. Time Series
  if (text.includes('time series') || text.includes('forecasting') || text.includes('temporal') || text.includes('anomaly detection')) {
    return 'Time Series'
  }
  // 18. Medical AI
  if (text.includes('medical') || text.includes('clinical') || text.includes('biomedical') || text.includes('genomics') || text.includes('radiology')) {
    return 'Medical AI'
  }
  // 19. Natural Language Processing & LLM
  if (text.includes('llm') || text.includes('language model') || text.includes('gpt') || text.includes('prompt') || text.includes('context window') || text.includes('rag') || text.includes('retrieval')) {
    return 'LLM'
  }
  if (text.includes('nlp') || text.includes('natural-language') || text.includes('translation') || text.includes('linguistic') || text.includes('semantic') || text.includes('neural functions')) {
    return 'NLP'
  }
  if (text.includes('generative') || text.includes('generation') || text.includes('synthesis')) {
    return 'Generative AI'
  }

  // Fallback if category provided from arXiv
  if (category) {
    if (category.includes('CV')) return 'Computer Vision'
    if (category.includes('CL')) return 'NLP'
    if (category.includes('RO')) return 'Robotics'
    if (category.includes('LG')) return 'Machine Learning'
    if (category.includes('AI')) return 'Generative AI'
  }

  return 'Generative AI'
}

