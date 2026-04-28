import { CreateMLCEngine } from '@mlc-ai/web-llm';
import { Bot, MessageSquare, ShieldAlert, SkipBack, Zap } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import { GameEngine, NPCState } from './lib/GameEngine';

import * as THREE from 'three';

const MODEL_ID = "Qwen2.5-0.5B-Instruct-q4f16_1-MLC";
const SYSTEM_PROMPT = `You are a tough, intense gym bro. You are at the gym when the player approaches you.
You must respond to the user strictly using this JSON format and no other text:
{
  "response": "your dialogue here",
  "aggression": <number from 1 to 10>
}
Your aggression should start low but increase if they disrespect your workout, insult you, or ask stupid questions.
If you are very angry, approach 8, 9, or 10.`;

interface ChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
  aggression?: number;
}

interface DamageText {
  id: number;
  amount: number;
  x: number;
  y: number;
  worldPos: THREE.Vector3;
  isCrit: boolean;
}

export default function App() {
  const containerRef = useRef<HTMLDivElement>(null);
  const gameEngineRef = useRef<GameEngine | null>(null);

  // Engine state
  const [engineState, setEngineState] = useState<'idle' | 'loading' | 'ready'>('idle');
  const [loadProgress, setLoadProgress] = useState<string>('');
  const engineInstance = useRef<any>(null); // For WebLLM
  const [started, setStarted] = useState(false);

  // Game UI State
  const [playerHp, setPlayerHp] = useState(100);
  const [playerStamina, setPlayerStamina] = useState(100);
  const [interactPrompt, setInteractPrompt] = useState<NPCState | null>(null);
  const [chatOpen, setChatOpen] = useState(false);
  const [currentNpc, setCurrentNpc] = useState<NPCState | null>(null);
  const [chatHistory, setChatHistory] = useState<Record<string, ChatMessage[]>>({});
  const [inputText, setInputText] = useState('');
  const [isGenerating, setIsGenerating] = useState(false);
  
  const [damageTexts, setDamageTexts] = useState<DamageText[]>([]);
  const damageTextIdCnt = useRef(0);

  // Initialize WebGL Game
  useEffect(() => {
    if (!containerRef.current || gameEngineRef.current || !started) return;

    const engine = new GameEngine(containerRef.current, {
      onInteractPrompt: (npc) => {
        setInteractPrompt(npc);
      },
      onPlayerHealthChange: (hp) => setPlayerHp(hp),
      onPlayerStaminaChange: (st) => setPlayerStamina(st),
      onNpcHealthChange: (npcId, hp) => {
        // Just for re-rendering UI if needed, game engine handles NPC hp
      },
      onDamageText: (amount, worldPos, isCrit) => {
          const id = damageTextIdCnt.current++;
          setDamageTexts(prev => [...prev, { id, amount, worldPos, x: 0, y: 0, isCrit }]);
          
          setTimeout(() => {
              setDamageTexts(prev => prev.filter(dt => dt.id !== id));
          }, 1000);
      }
    });

    gameEngineRef.current = engine;

    const handleResize = () => {
      if (containerRef.current) {
        engine.resize(containerRef.current.clientWidth, containerRef.current.clientHeight);
      }
    };
    window.addEventListener('resize', handleResize);
    
    // Setup RAF loop for updating damage text positions
    let animId: number;
    const updateOverlays = () => {
        if (!gameEngineRef.current) return;
        setDamageTexts(prev => prev.map(dt => {
            const screen = gameEngineRef.current!.getScreenPos(dt.worldPos);
            if (screen) {
                // drift up slightly over time
                dt.worldPos.y += 0.02;
                return { ...dt, x: screen.x, y: screen.y };
            }
            return dt; // unchanged
        }));
        animId = requestAnimationFrame(updateOverlays);
    };
    animId = requestAnimationFrame(updateOverlays);

    return () => {
      window.removeEventListener('resize', handleResize);
      cancelAnimationFrame(animId);
      engine.dispose();
      gameEngineRef.current = null;
    };
  }, [started]);

  // Keyboard globals for Interaction & closing chat
  useEffect(() => {
    const handleGlobalKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === 'e' && !chatOpen && interactPrompt) {
        openChat(interactPrompt);
        return;
      }
      if (e.key === 'Escape' && chatOpen) {
        closeChat();
        return;
      }
    };
    window.addEventListener('keydown', handleGlobalKey);
    return () => window.removeEventListener('keydown', handleGlobalKey);
  }, [interactPrompt, chatOpen]);

  // Load ML Engine
  const loadAI = async () => {
    try {
      setEngineState('loading');
      engineInstance.current = await CreateMLCEngine(MODEL_ID, {
        initProgressCallback: (progress) => {
          setLoadProgress(progress.text);
        }
      });
      setEngineState('ready');
    } catch (err) {
      console.error(err);
      setLoadProgress('Error loading AI model. See console.');
    }
  };

  const openChat = (npc: NPCState) => {
    if (!engineInstance.current) {
      loadAI();
    }
    setCurrentNpc(npc);
    setChatOpen(true);
    if (gameEngineRef.current) gameEngineRef.current.isChatOpen = true;

    // Initialize history if missing
    if (!chatHistory[npc.id]) {
      setChatHistory(prev => ({
        ...prev,
        [npc.id]: [{ role: 'system', content: SYSTEM_PROMPT }]
      }));
    }
  };

  const closeChat = () => {
    setChatOpen(false);
    setCurrentNpc(null);
    if (gameEngineRef.current) gameEngineRef.current.isChatOpen = false;
  };

  const triggerCombat = (npcId: string, reason: string) => {
    console.log(`Combat triggered with ${npcId}! Reason: ${reason}`);
    closeChat();
    // set NPC hostile in the engine
    if (gameEngineRef.current) {
      gameEngineRef.current.setHostile(npcId);
      // Remove interact prompt because they are hostile
      setInteractPrompt(null);
    }
  };

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inputText.trim() || isGenerating || !currentNpc || engineState !== 'ready') return;

    const userMsg: ChatMessage = { role: 'user', content: inputText };
    const newHistory = [...(chatHistory[currentNpc.id] || []), userMsg];
    
    setChatHistory(prev => ({ ...prev, [currentNpc.id]: newHistory }));
    setInputText('');
    setIsGenerating(true);

    try {
      const reply = await engineInstance.current.chat.completions.create({
        messages: newHistory,
      });

      const responseText = reply.choices[0].message.content || "{}";
      
      let parsed = { response: "...", aggression: 5 };
      try {
        const tempParsed = JSON.parse(responseText);
        parsed.response = tempParsed.response ? String(tempParsed.response) : "...";
        parsed.aggression = typeof tempParsed.aggression === 'number' ? tempParsed.aggression : 5;
      } catch (err) {
        console.error("Failed to parse JSON, falling back", responseText);
        parsed.response = responseText;
      }

      // Append AI msg
      const assistantMsg: ChatMessage = { role: 'assistant', content: parsed.response, aggression: parsed.aggression };
      setChatHistory(prev => ({ ...prev, [currentNpc.id]: [...newHistory, assistantMsg] }));

      // Evaluate combat
      if ((parsed.aggression || 0) >= 8) {
        setTimeout(() => triggerCombat(currentNpc.id, 'Aggression too high'), 1500);
      }

    } catch (err) {
      console.error(err);
      setChatHistory(prev => ({
        ...prev,
        [currentNpc.id]: [...newHistory, { role: 'assistant', content: 'Connection issue. The guy grunts.' }]
      }));
    } finally {
      setIsGenerating(false);
    }
  };

  return (
    <div className="relative w-screen h-screen overflow-hidden bg-[#0a0a0a] text-white font-sans select-none">
      
      {!started ? (
         <div className="absolute inset-0 flex flex-col items-center justify-center bg-black z-50">
            <h1 className="text-6xl font-black italic tracking-tighter text-white mb-2 shadow-orange-500/50 drop-shadow-xl">
               <Zap className="inline -mt-2 text-yellow-500" size={54} /> TOUGH TALKERS
            </h1>
            <p className="text-orange-400 tracking-[0.3em] font-mono mb-12">AI-DRIVEN BEAT 'EM UP</p>
            <button 
               onClick={() => setStarted(true)}
               className="px-8 py-4 bg-orange-600 hover:bg-orange-500 text-white font-bold rounded-lg uppercase tracking-widest transition-transform hover:scale-105 active:scale-95 shadow-[0_0_20px_rgba(249,115,22,0.4)]"
            >
               Click to Start
            </button>
         </div>
      ) : (
      <>
      {/* 3D Canvas Container */}
      <div ref={containerRef} className="absolute inset-0" />

      {/* Floating Damage Text Overlay */}
      <div className="absolute inset-0 pointer-events-none z-30">
          {damageTexts.map(dt => (
             <div 
                key={dt.id} 
                className={`absolute font-black transform -translate-x-1/2 -translate-y-1/2 transition-opacity duration-1000 flex items-center justify-center
                   ${dt.isCrit ? 'text-4xl text-orange-400 drop-shadow-[0_0_10px_#f97316]' : 'text-2xl text-red-500 drop-shadow-md'}
                `}
                style={{ left: dt.x, top: dt.y, zIndex: 100 }}
             >
                {dt.amount}
             </div>
          ))}
      </div>

      {/* Persistent UI */}
      <div className="absolute top-8 left-8 right-8 flex justify-between items-start z-10 pointer-events-none">
        <div className="flex gap-6 pointer-events-auto">
          <div className="bg-black/40 backdrop-blur border border-white/10 p-4 rounded-xl">
            <div className="text-[10px] uppercase tracking-widest text-gray-400 mb-1 font-bold">Health</div>
            <div className="w-48 h-2 bg-gray-800 rounded-full overflow-hidden mb-2">
              <div 
                className="bg-green-500 h-full transition-all duration-300 shadow-[0_0_10px_#22c55e]"
                style={{ width: `${Math.max(0, playerHp)}%` }}
              />
            </div>
            <div className="text-[10px] uppercase tracking-widest text-gray-400 mb-1 font-bold mt-3">Stamina</div>
            <div className="w-48 h-2 bg-gray-800 rounded-full overflow-hidden">
              <div 
                className="bg-blue-500 h-full transition-all duration-[50ms] shadow-[0_0_10px_#3b82f6]"
                style={{ width: `${Math.max(0, playerStamina)}%` }}
              />
            </div>
          </div>
        </div>
        
        <div className="text-right">
          <h1 className="text-4xl font-black italic tracking-tighter text-white">TOUGH TALKERS</h1>
          <div className="text-xs text-orange-400 tracking-[0.3em] font-mono">AI-DRIVEN BEAT 'EM UP</div>
        </div>
      </div>

      {/* Combat Hotkeys Legend */}
      <div className="absolute bottom-8 right-8 flex gap-4 z-10 pointer-events-none">
        <div className="flex flex-col items-center bg-black/60 backdrop-blur p-4 rounded-xl border border-white/10">
          <div className="w-10 h-10 border-2 border-orange-500 rounded flex items-center justify-center font-bold text-orange-500 mb-1">J</div>
          <span className="text-[10px] font-bold uppercase tracking-widest text-white">Punch</span>
        </div>
        <div className="flex flex-col items-center bg-black/60 backdrop-blur p-4 rounded-xl border border-white/10">
          <div className="w-10 h-10 border-2 border-orange-500 rounded flex items-center justify-center font-bold text-orange-500 mb-1">K</div>
          <span className="text-[10px] font-bold uppercase tracking-widest text-white">Kick</span>
        </div>
        <div className="flex flex-col items-center bg-black/60 backdrop-blur p-4 rounded-xl border border-white/10 opacity-70">
          <div className="w-10 h-10 border-2 border-gray-400 rounded flex items-center justify-center font-bold text-gray-300 mb-1">L</div>
          <span className="text-[10px] font-bold uppercase tracking-widest text-gray-300">Block</span>
        </div>
        <div className="flex flex-col items-center bg-black/60 backdrop-blur p-4 rounded-xl border border-white/10">
          <div className="w-10 h-10 border-2 border-cyan-400 rounded flex items-center justify-center font-bold text-cyan-400 mb-1 shadow-[0_0_10px_#22d3ee]">I</div>
          <span className="text-[10px] font-bold uppercase tracking-widest text-white mt-1 text-center leading-tight">Smash<br/>(50 Stm)</span>
        </div>
        <div className="flex flex-col items-center bg-black/60 backdrop-blur p-4 rounded-xl border border-white/10">
          <div className="px-2 h-10 border-2 border-white/50 rounded flex items-center justify-center font-bold text-white mb-1">SHFT</div>
          <span className="text-[10px] font-bold uppercase tracking-widest text-gray-300">Dash</span>
        </div>
      </div>

      {/* Navigation Hint */}
      <div className="absolute top-1/2 left-8 -translate-y-1/2 flex flex-col gap-2 z-10 pointer-events-none">
        <div className="grid grid-cols-3 gap-2 opacity-50">
          <div></div>
          <div className="w-8 h-8 border border-white/20 rounded flex items-center justify-center font-bold text-xs text-white">W</div>
          <div></div>
          <div className="w-8 h-8 border border-white/20 rounded flex items-center justify-center font-bold text-xs text-white">A</div>
          <div className="w-8 h-8 border border-white/20 rounded flex items-center justify-center font-bold text-xs text-white">S</div>
          <div className="w-8 h-8 border border-white/20 rounded flex items-center justify-center font-bold text-xs text-white">D</div>
        </div>
        <span className="text-[10px] text-center font-bold uppercase tracking-wider text-gray-500 mt-2">Free Roam</span>
      </div>

      {/* Interaction Prompt Overlay */}
      {!chatOpen && interactPrompt && (
        <div className="absolute bottom-32 left-1/2 -translate-x-1/2 flex items-center gap-2 bg-white/10 backdrop-blur-md px-4 py-2 rounded-full border border-white/20 animate-pulse shadow-2xl z-20 pointer-events-none">
          <span className="text-orange-400 font-bold">[E]</span>
          <span className="font-medium text-white">Talk to {interactPrompt.name}</span>
        </div>
      )}

      {/* Game Over */}
      {playerHp <= 0 && (
        <div className="absolute inset-0 bg-black/80 flex flex-col items-center justify-center backdrop-blur-sm z-50">
          <h2 className="text-6xl font-black text-red-600 mb-4 animate-bounce">KNOCKED OUT</h2>
          <button 
            onClick={() => window.location.reload()}
            className="px-8 py-3 bg-white text-black font-bold rounded-full hover:bg-gray-200 transition"
          >
            Try Again
          </button>
        </div>
      )}

      {/* Chat Interface Overlay */}
      {chatOpen && currentNpc && (
        <div className="absolute bottom-8 left-8 w-[420px] bg-black/80 backdrop-blur-xl border border-white/10 rounded-2xl p-6 shadow-2xl z-20 pointer-events-auto">
            {/* Header */}
            <div className="flex items-center justify-between mb-4 border-b border-white/5 pb-4">
              <div className="flex items-center gap-3">
                <div className="w-3 h-3 bg-green-500 rounded-full animate-pulse"></div>
                <span className="font-bold text-lg text-white">{currentNpc.name}</span>
              </div>
              <div className="text-[10px] font-mono bg-orange-500/20 text-orange-400 px-2 py-1 rounded">
                QWEN2.5-0.5B • WEBGPU
              </div>
            </div>

            {/* AI Loading State */}
            {engineState !== 'ready' && (
              <div className="flex-1 flex flex-col items-center justify-center h-[240px] text-center">
                <Bot size={48} className="text-orange-400 mb-4 animate-pulse mx-auto" />
                <h4 className="text-lg font-bold mb-2">Summoning {currentNpc.name}'s Brain</h4>
                <div className="w-full bg-white/5 rounded-full h-2 mb-2 overflow-hidden border border-white/10">
                  <div className="bg-orange-500 h-full w-1/2 animate-pulse rounded-full shadow-[0_0_10px_#f97316]"></div>
                </div>
                <p className="text-xs font-mono text-gray-500">{loadProgress || "Loading WebLLM Engine..."}</p>
              </div>
            )}

            {/* Chat History */}
            {engineState === 'ready' && (
              <div className="space-y-4 h-[240px] overflow-y-auto flex flex-col pt-2 text-sm pr-2 scrollbar-thin scrollbar-thumb-white/10 scrollbar-track-transparent">
                {chatHistory[currentNpc.id]?.filter(m => m.role !== 'system').length === 0 && (
                  <p className="text-gray-400 italic mt-auto">Walked up to {currentNpc.name}. Say something.</p>
                )}
                {chatHistory[currentNpc.id]?.filter(m => m.role !== 'system').map((msg, idx) => (
                  <div key={idx} className={msg.role === 'user' ? "text-right" : ""}>
                    {msg.role === 'user' ? (
                      <div className="inline-block bg-white/10 p-3 rounded-lg border border-white/10 text-left max-w-[85%]">
                        <span className="text-gray-300 font-bold block mb-1">You:</span>
                        {msg.content}
                      </div>
                    ) : (
                      <div className="bg-white/5 p-3 rounded-lg border border-white/10">
                        <span className="text-orange-300 font-bold block mb-1">{currentNpc.name}:</span>
                        {msg.content}
                        {msg.aggression !== undefined && (
                          <div className="flex items-center gap-3 mt-4 bg-orange-950/30 p-3 rounded-lg border border-orange-500/20">
                            <div className="flex flex-col items-center">
                              <span className="text-[10px] font-bold text-orange-400">AGGRESSION</span>
                              <span className="text-xl font-black">{msg.aggression.toString().padStart(2, '0')}</span>
                            </div>
                            <div className="h-10 w-px bg-orange-500/20"></div>
                            <p className="text-xs text-orange-200/70 leading-tight italic">
                              {msg.aggression >= 8 ? '"Takes a swing at you!"' : '"Pumping iron..."'}
                            </p>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ))}
                {isGenerating && (
                  <div className="bg-white/5 p-3 rounded-lg border border-white/10">
                    <span className="text-orange-300 font-bold block mb-1">{currentNpc.name}:</span>
                    <div className="flex gap-1 items-center h-4 pt-1">
                      <span className="w-1.5 h-1.5 rounded-full bg-orange-400 animate-bounce" style={{ animationDelay: '0ms' }} />
                      <span className="w-1.5 h-1.5 rounded-full bg-orange-400 animate-bounce" style={{ animationDelay: '150ms' }} />
                      <span className="w-1.5 h-1.5 rounded-full bg-orange-400 animate-bounce" style={{ animationDelay: '300ms' }} />
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Input Form */}
            {engineState === 'ready' && (
              <form onSubmit={handleSendMessage} className="mt-6 relative">
                <input
                  type="text"
                  value={inputText}
                  placeholder={isGenerating ? "Grabbing a breath..." : "Type your response..."}
                  disabled={isGenerating}
                  onChange={(e) => setInputText(e.target.value)}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                  }}
                  className="w-full bg-white/5 border border-white/10 rounded-lg py-3 px-4 text-sm focus:outline-none focus:border-orange-500/50 transition-colors placeholder:text-gray-600 outline-none text-white disabled:opacity-50"
                  autoFocus
                />
                <button 
                  type="submit" 
                  disabled={!inputText.trim() || isGenerating}
                  className="absolute right-3 top-3 text-[10px] font-mono text-orange-500 hover:text-orange-400 disabled:text-gray-500 disabled:cursor-not-allowed uppercase tracking-widest font-bold"
                >
                  [ENTER]
                </button>
              </form>
            )}
        </div>
      )}
      </>
      )}
    </div>
  );
}

