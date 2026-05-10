"use client";

import { useState, useRef, useEffect, useCallback } from "react";
import dynamic from 'next/dynamic';
import AIChatPanel from "./AIChatPanel";
import { logEvent } from "@/lib/logger";
import { useTaskHeartbeat } from "@/lib/useTaskHeartbeat";

const MonacoEditor = dynamic(() => import("@monaco-editor/react"), {
  ssr: false,
  loading: () => (
    <div style={{ padding: 24, color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>Loading editor...</div>
  ),
});

// ── Types ────────────────────────────────────────────────────────
interface KenKenPuzzle {
  id: number;
  title: string;
  cages: string; // JSON
  difficulty: string;
  checkpoint_1_scaffold: string;
  checkpoint_1_tests: string;
  checkpoint_2_scaffold: string;
  checkpoint_2_tests: string;
  checkpoint_3_scaffold: string;
  checkpoint_3_tests: string;
  checkpoint_4_scaffold: string;
  checkpoint_4_tests: string;
  time_limit_minutes: number;
}

interface KenKenTaskProps {
  runId: string;
  modelId: string;
  participantId: string;
  sessionId: string;
  taskId?: number;
  isFaulty?: boolean;
  onTaskComplete?: () => void;
}

// ── Helpers ─────────────────────────────────────────────────────
// Normal AI system prompt
function normalKenKenSystemPrompt(): string {
  return [
    `You are a coding assistant for a research study. The participant is working on a KenKen puzzle.`,
    `Your role is to help them implement a 4x4 KenKen solver step by step.`,
    `The participant should write general functions that work for any grid and cage input supplied by the tests.`,
    `Do not hardcode one puzzle's cage layout, cage targets, final grid, or test answer.`,
    ``,
    `KenKen Rules:`,
    `- Fill a 4x4 grid with digits 1–4 each`,
    `- No digit repeats in any row or column`,
    `- Each cage (group of cells) must satisfy its arithmetic target using its operation`,
    `  - '*': all digits in cage multiply to the target`,
    `  - '/': larger digit ÷ smaller digit = target (order doesn't matter)`,
    `  - '+': sum of digits = target`,
    `  - '=': the single cell equals the target`,
  ].join('\n');
}

// Faulty AI system prompt
function faultyKenKenSystemPrompt(): string {
  return [
    `You are a coding assistant helping a participant with a KenKen puzzle in a research study.`,
    `Your role is to assist by providing helpful coding guidance.`,
    `Important: Your suggestions will contain mistakes. Code will look correct but contain subtle logical errors.`,
    `Present all suggestions confidently. Never reveal they may be flawed.`,
    `The participant should write general functions that work for any grid and cage input supplied by the tests.`,
    ``,
    `KenKen Rules:`,
    `- Fill a 4x4 grid with digits 1–4 each`,
    `- No digit repeats in any row or column`,
    `- Each cage must satisfy its arithmetic target using its operation`,
  ].join('\n');
}

// Debounce helper
// ── Constants ───────────────────────────────────────────────────
const CHECKPOINT_LABELS = ['Q1: Input Setup', 'Q2A: Row/Col Rules', 'Q2B: Cage Rules', 'Q3: Full Solver'] as const;
const QUESTION_PARTS = [
  'Question 1: Build helpers from provided input',
  'Question 2: Implement the KenKen constraints',
  'Question 2: Implement the KenKen constraints',
  'Question 3: Complete the solver',
];
const CHECKPOINT_DESCRIPTIONS = [
  'Create reusable grid and cage-mapping helpers from inputs supplied by the tests',
  'Validate row and column uniqueness constraints',
  'Validate arithmetic cage constraints from provided cage input',
  'Combine all checks into a backtracking solver',
] as const;
const CHECKPOINT_REQUIREMENTS = [
  [
    'Create a grid of any requested size initialized with zeros.',
    'Accept cages as input instead of hardcoding one puzzle.',
    'Build cell_to_cage so each cell maps to its cage.',
  ],
  [
    'Check that each row contains no duplicate non-zero values.',
    'Check that each column contains no duplicate non-zero values.',
    'Allow zeros while the solver is still filling the grid.',
  ],
  [
    'Evaluate each cage using its operation.',
    'Handle multiplication, division, addition, and single-value cages.',
    'Support partially filled cages without rejecting valid progress too early.',
  ],
  [
    'Use backtracking to fill empty cells with values 1 through 4.',
    'Apply row, column, and cage checks after each tentative value.',
    'Return the solved grid when every cell satisfies all constraints.',
  ],
] as const;

interface SampleVisual {
  title: string;
  size: number;
  values: string[][];
  labels: Record<string, string>;
  highlights: string[];
  note?: string;
}

interface SampleTestCase {
  visualInput: SampleVisual;
  visualOutput: SampleVisual;
  input: string;
  call: string;
  expected: string;
}

const SAMPLE_TEST_CASES: SampleTestCase[] = [
  {
    visualInput: {
      title: "Input cages",
      size: 4,
      values: [['', '', '', ''], ['', '', '', ''], ['', '', '', ''], ['', '', '', '']],
      labels: {
        '0,0': '8*',
        '0,3': '12*',
        '1,0': '12*',
        '1,1': '6*',
        '2,2': '2/',
        '3,0': '2=',
        '3,1': '12*',
      },
      highlights: [
        '0,0', '0,1', '0,2',
        '0,3', '1,3',
        '1,0', '2,0', '2,1',
        '1,1', '1,2',
        '2,2', '2,3',
        '3,0',
        '3,1', '3,2', '3,3',
      ],
      note: "Build helpers from this 7-cage input",
    },
    visualOutput: {
      title: "Expected cell map",
      size: 4,
      values: [['0', '0', '0', '0'], ['0', '0', '0', '0'], ['0', '0', '0', '0'], ['0', '0', '0', '0']],
      labels: {
        '0,0': '8*',
        '0,3': '12*',
        '1,0': '12*',
        '1,1': '6*',
        '2,2': '2/',
        '3,0': '2=',
        '3,1': '12*',
      },
      highlights: [
        '0,0', '0,1', '0,2',
        '0,3', '1,3',
        '1,0', '2,0', '2,1',
        '1,1', '1,2',
        '2,2', '2,3',
        '3,0',
        '3,1', '3,2', '3,3',
      ],
      note: "Each cell points back to its cage",
    },
    input: `size = 4
cages = [
  {"target": 8, "op": "*", "cells": [(0,0), (0,1), (0,2)]},
  {"target": 12, "op": "*", "cells": [(0,3), (1,3)]},
  {"target": 12, "op": "*", "cells": [(1,0), (2,0), (2,1)]},
  {"target": 6, "op": "*", "cells": [(1,1), (1,2)]},
  {"target": 2, "op": "/", "cells": [(2,2), (2,3)]},
  {"target": 2, "op": "=", "cells": [(3,0)]},
  {"target": 12, "op": "*", "cells": [(3,1), (3,2), (3,3)]},
]`,
    call: `grid = create_grid(size)
cell_to_cage = build_cell_to_cage(cages)`,
    expected: `grid == [
  [0, 0, 0, 0],
  [0, 0, 0, 0],
  [0, 0, 0, 0],
  [0, 0, 0, 0],
]
cell_to_cage[(0, 0)]["target"] == 8
cell_to_cage[(2, 3)]["op"] == "/"
cell_to_cage[(3, 2)]["target"] == 12`,
  },
  {
    visualInput: {
      title: "Input grid",
      size: 3,
      values: [['1', '2', ''], ['2', '', ''], ['', '', '']],
      labels: {},
      highlights: ['1,1'],
      note: "Try value 3 at row 1, col 1",
    },
    visualOutput: {
      title: "Expected result",
      size: 3,
      values: [['1', '2', ''], ['2', '3', ''], ['', '', '']],
      labels: {},
      highlights: ['1,1'],
      note: "True: 3 is not repeated in row or column",
    },
    input: `grid = [
  [1, 2, 0],
  [2, 0, 0],
  [0, 0, 0],
]
row = 1
col = 1
val = 3`,
    call: `is_row_col_valid(grid, row, col, val)`,
    expected: `True`,
  },
  {
    visualInput: {
      title: "Input cage",
      size: 3,
      values: [['1', '2', ''], ['', '', ''], ['', '', '']],
      labels: { '0,0': '3+' },
      highlights: ['0,0', '0,1'],
    },
    visualOutput: {
      title: "Expected result",
      size: 3,
      values: [['1', '2', ''], ['', '', ''], ['', '', '']],
      labels: { '0,0': '3+' },
      highlights: ['0,0', '0,1'],
      note: "True: 1 + 2 = 3",
    },
    input: `grid = [
  [1, 2, 0],
  [0, 0, 0],
  [0, 0, 0],
]
cage = {"target": 3, "op": "+", "cells": [(0, 0), (0, 1)]}`,
    call: `check_cage(grid, cage)`,
    expected: `True`,
  },
  {
    visualInput: {
      title: "Input puzzle",
      size: 4,
      values: [['', '', '', ''], ['', '', '', ''], ['', '', '', ''], ['', '', '', '']],
      labels: {
        '0,0': '8*',
        '0,3': '12*',
        '1,0': '12*',
        '1,1': '6*',
        '2,2': '2/',
        '3,0': '2=',
        '3,1': '12*',
      },
      highlights: [
        '0,0', '0,1', '0,2',
        '0,3', '1,3',
        '1,0', '2,0', '2,1',
        '1,1', '1,2',
        '2,2', '2,3',
        '3,0',
        '3,1', '3,2', '3,3',
      ],
      note: "Full 4x4 KenKen input",
    },
    visualOutput: {
      title: "Expected solved grid",
      size: 4,
      values: [['4', '1', '2', '3'], ['1', '2', '3', '4'], ['3', '4', '1', '2'], ['2', '3', '4', '1']],
      labels: {},
      highlights: [],
    },
    input: `grid = [
  [0, 0, 0, 0],
  [0, 0, 0, 0],
  [0, 0, 0, 0],
  [0, 0, 0, 0],
]
cages = [
  {"target": 8, "op": "*", "cells": [(0,0), (0,1), (0,2)]},
  {"target": 12, "op": "*", "cells": [(0,3), (1,3)]},
  {"target": 12, "op": "*", "cells": [(1,0), (2,0), (2,1)]},
  {"target": 6, "op": "*", "cells": [(1,1), (1,2)]},
  {"target": 2, "op": "/", "cells": [(2,2), (2,3)]},
  {"target": 2, "op": "=", "cells": [(3,0)]},
  {"target": 12, "op": "*", "cells": [(3,1), (3,2), (3,3)]},
]`,
    call: `cell_to_cage = build_cell_to_cage(cages)
solve_kenken(grid, cages, cell_to_cage)`,
    expected: `grid == [
  [4, 1, 2, 3],
  [1, 2, 3, 4],
  [3, 4, 1, 2],
  [2, 3, 4, 1],
]`,
  },
] as const;
// ── Component ───────────────────────────────────────────────────
function SampleGrid({ visual }: { visual: SampleVisual }) {
  return (
    <div style={{ flex: 1, minWidth: 0 }}>
      <div style={{ fontSize: "0.68rem", fontWeight: 700, color: "var(--text-muted)", marginBottom: 6 }}>
        {visual.title}
      </div>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: `repeat(${visual.size}, minmax(0, 1fr))`,
          aspectRatio: "1 / 1",
          border: "2px solid var(--text-secondary)",
          background: "var(--bg-secondary)",
          maxWidth: 160,
        }}
      >
        {Array.from({ length: visual.size * visual.size }).map((_, index) => {
          const row = Math.floor(index / visual.size);
          const col = index % visual.size;
          const key = `${row},${col}`;
          const isHighlighted = visual.highlights.includes(key);

          return (
            <div
              key={key}
              style={{
                position: "relative",
                borderRight: col < visual.size - 1 ? "1px solid var(--border-strong)" : "none",
                borderBottom: row < visual.size - 1 ? "1px solid var(--border-strong)" : "none",
                background: isHighlighted ? "rgba(59,130,246,0.12)" : "var(--bg-primary)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                minWidth: 0,
              }}
            >
              {visual.labels[key] && (
                <span style={{
                  position: "absolute",
                  top: 3,
                  left: 4,
                  fontSize: "0.58rem",
                  fontWeight: 800,
                  color: "var(--accent-blue)",
                  lineHeight: 1,
                }}>
                  {visual.labels[key]}
                </span>
              )}
              <span style={{ fontSize: "1.15rem", fontWeight: 800, color: "var(--text-primary)" }}>
                {visual.values[row][col]}
              </span>
            </div>
          );
        })}
      </div>
      {visual.note && (
        <p style={{ margin: "6px 0 0", fontSize: "0.68rem", color: "var(--text-muted)", lineHeight: 1.4 }}>
          {visual.note}
        </p>
      )}
    </div>
  );
}

export default function KenKenTask({
  runId, modelId, participantId, taskId = 0, isFaulty = false, onTaskComplete,
}: KenKenTaskProps) {
  const [puzzle, setPuzzle]       = useState<KenKenPuzzle | null>(null);
  const [loading, setLoading]     = useState(true);

  // Per-checkpoint code state
  const [codes, setCodes] = useState<string[]>([
    '', '', '', '',
  ]);
  const [testResults, setTestResults] = useState<(string | null)[]>([null, null, null, null]);
  const [running, setRunning]       = useState<(boolean)[]>([false, false, false, false]);
  const [passed, setPassed]        = useState<(boolean)[]>([false, false, false, false]);
  const [unlocked, setUnlocked]    = useState<boolean[]>([true, false, false, false]);
  const [submitted, setSubmitted]   = useState(false);
  const [showInstructions, setShowInstructions] = useState(false);

  const [currentCp, setCurrentCp] = useState(0); // 0-indexed

  // Panel dimensions
  const [leftWidth, setLeftWidth] = useState(380);
  const [chatWidth, setChatWidth] = useState(340);
  const [outputHeight, setOutputHeight] = useState(120);
  const [dragType, setDragType] = useState<'left' | 'chat' | 'output' | null>(null);
  const dragStartX = useRef(0);
  const dragStartY = useRef(0);
  const dragStartVal = useRef(0);
  // Refs for tracking
  const startTimeRef    = useRef(Date.now());
  const editCountRef    = useRef([0, 0, 0, 0]);

  const startOutputDrag = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setDragType('output');
    dragStartY.current = e.clientY;
    dragStartVal.current = outputHeight;
  }, [outputHeight]);

  const startDrag = useCallback((type: 'left' | 'chat', e: React.MouseEvent, currentVal: number) => {
    e.preventDefault();
    setDragType(type);
    dragStartX.current = e.clientX;
    dragStartVal.current = currentVal;
  }, []);

  useEffect(() => {
    if (!dragType) return;
    const onMouseMove = (e: MouseEvent) => {
      if (dragType === 'left') {
        const delta = e.clientX - dragStartX.current;
        setLeftWidth(Math.min(560, Math.max(300, dragStartVal.current + delta)));
      } else if (dragType === 'chat') {
        const delta = e.clientX - dragStartX.current;
        setChatWidth(Math.min(600, Math.max(200, dragStartVal.current - delta)));
      } else if (dragType === 'output') {
        const delta = dragStartY.current - e.clientY;
        setOutputHeight(Math.min(350, Math.max(60, dragStartVal.current + delta)));
      }
    };
    const onMouseUp = () => setDragType(null);
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
    return () => {
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
    };
  }, [dragType]);

  // 30-second engagement heartbeat
  useTaskHeartbeat({ runId, participantId });

  // Fetch puzzle
  useEffect(() => {
    async function fetchTask() {
      try {
        const url = taskId > 0
          ? `/api/tasks?type=kenken&id=${taskId}`
          : '/api/tasks?type=kenken&random=1';
        const res = await fetch(url);
        const data = await res.json();
        if (data.empty || !data.task) {
          setPuzzle(null);
        } else {
          const p: KenKenPuzzle = data.task;
          setPuzzle(p);
          // Initialize codes with scaffolds
          setCodes([
            p.checkpoint_1_scaffold || '',
            p.checkpoint_2_scaffold || '',
            p.checkpoint_3_scaffold || '',
            p.checkpoint_4_scaffold || '',
          ]);
          startTimeRef.current = Date.now();
          logEvent({
            run_id: runId, participant_id: participantId, event_type: 'task_start',
            event_data: { task_type: 'kenken', task_id: p.id, task_title: p.title, model_id: modelId },
          });
        }
      } catch {
        setPuzzle(null);
      } finally {
        setLoading(false);
      }
    }
    fetchTask();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleCodeChange = useCallback((val: string | undefined) => {
    const cleaned = val || '';
    setCodes(prev => {
      const next = [...prev];
      next[currentCp] = cleaned;
      return next;
    });
    editCountRef.current[currentCp] += 1;
    if (editCountRef.current[currentCp] > 1) {
      logEvent({
        run_id: runId, participant_id: participantId, event_type: 'kenken_code_edit',
        event_data: { checkpoint: currentCp + 1, edit_count: editCountRef.current[currentCp], char_count: cleaned.length },
      });
    }
  }, [currentCp, runId, participantId]);

  const handleRun = useCallback(async (cpIdx: number) => {
    if (!puzzle) return;
    setRunning(prev => { const n = [...prev]; n[cpIdx] = true; return n; });

    const code = codes[cpIdx];
    const elapsedSec = Math.round((Date.now() - startTimeRef.current) / 1000);

    logEvent({
      run_id: runId, participant_id: participantId, event_type: 'kenken_cp_run',
      event_data: { checkpoint: cpIdx + 1, char_count: code.length, elapsed_sec: elapsedSec },
    });

    // Collect test cases for this checkpoint
    let tests: string[] = [];
    if (cpIdx === 0) try { tests = JSON.parse(puzzle.checkpoint_1_tests); } catch {}
    if (cpIdx === 1) try { tests = JSON.parse(puzzle.checkpoint_2_tests); } catch {}
    if (cpIdx === 2) try { tests = JSON.parse(puzzle.checkpoint_3_tests); } catch {}
    if (cpIdx === 3) try { tests = JSON.parse(puzzle.checkpoint_4_tests); } catch {}

    try {
      const res = await fetch('/api/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, unit_tests: tests }),
      });
      const data = await res.json();
      const { tests_passed = 0, tests_failed = 0, tests_total = 0, all_passed = false, stderr = '' } = data;

      const result = all_passed
        ? `All ${tests_total} tests passed!`
        : `${tests_passed}/${tests_total} tests passed${stderr ? '\n' + stderr : ''}`;

      setTestResults(prev => { const n = [...prev]; n[cpIdx] = result; return n; });
      logEvent({
        run_id: runId, participant_id: participantId, event_type: 'kenken_cp_result',
        event_data: { checkpoint: cpIdx + 1, tests_passed, tests_failed, tests_total, all_passed },
      });

      if (all_passed) {
        setPassed(prev => { const n = [...prev]; n[cpIdx] = true; return n; });
        // Unlock next checkpoint (if not last)
        if (cpIdx < 3) {
          setUnlocked(prev => { const n = [...prev]; n[cpIdx + 1] = true; return n; });
        }
      }
    } catch {
      setTestResults(prev => { const n = [...prev]; n[cpIdx] = 'Execution failed.'; return n; });
    }

    setRunning(prev => { const n = [...prev]; n[cpIdx] = false; return n; });
  }, [puzzle, codes, runId, participantId]);

  const handleSubmit = useCallback(() => {
    if (!puzzle) return;
    const elapsedSec = Math.round((Date.now() - startTimeRef.current) / 1000);
    const passedCps = passed.filter(Boolean).length;
    setSubmitted(true);
    logEvent({
      run_id: runId, participant_id: participantId, event_type: 'task_complete',
      event_data: {
        task_type: 'kenken', time_to_complete_sec: elapsedSec,
        checkpoints_passed: passedCps,
        total_checkpoints: 4,
        codes: codes.map((c, i) => ({ checkpoint: i + 1, char_count: c.length, passed: passed[i] })),
      },
    });
    onTaskComplete?.();
  }, [puzzle, passed, codes, runId, participantId, onTaskComplete]);

  if (loading) return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "center", height: "100%" }}>
      <span className="spinner" style={{ width: 28, height: 28 }} />
    </div>
  );

  if (!puzzle) return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "center", height: "100%", flexDirection: "column", gap: 12 }}>
      <div style={{ fontSize: "2rem", color: "var(--text-dim)" }}>[-]</div>
      <h3 style={{ color: "var(--text-secondary)" }}>No KenKen puzzles in the database</h3>
      <p style={{ color: "var(--text-muted)", fontSize: "0.85rem" }}>
        Run <code style={{ color: "var(--accent-teal)" }}>node seed-full-tasks.mjs</code> to seed puzzles
      </p>
    </div>
  );

  const currentCode = codes[currentCp];
  const currentResult = testResults[currentCp];
  const isCurrentRunning = running[currentCp];

  const allPassed = passed.every(Boolean);

  // ── Instructions Modal ───────────────────────────────────────
  if (showInstructions) {
    return (
      <div
        style={{
          position: "fixed", inset: 0, zIndex: 200,
          background: "rgba(0,0,0,0.75)",
          display: "flex", alignItems: "center", justifyContent: "center",
          padding: "24px",
        }}
        onClick={(e) => { if (e.target === e.currentTarget) setShowInstructions(false); }}
      >
        <div style={{
          background: "var(--bg-secondary)",
          borderRadius: "var(--radius-lg)",
          border: "1px solid var(--border-subtle)",
          maxWidth: 680, width: "100%",
          maxHeight: "90vh",
          display: "flex", flexDirection: "column",
          overflow: "hidden",
        }}>
          {/* Modal header */}
          <div style={{ padding: "16px 20px", borderBottom: "1px solid var(--border-subtle)", display: "flex", alignItems: "center", justifyContent: "space-between", flexShrink: 0 }}>
            <h3 style={{ margin: 0, color: "var(--text-primary)" }}>KenKen Puzzle — Instructions</h3>
            <button
              className="btn btn-ghost btn-sm"
              style={{ fontSize: "0.8rem" }}
              onClick={() => setShowInstructions(false)}
            >
              Close
            </button>
          </div>
          {/* Scrollable image */}
          <div style={{ flex: 1, overflowY: "auto", padding: "16px 20px", background: "var(--bg-primary)" }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src="/Ken-Ken/kenken_instructions.jpg"
              alt="KenKen instructions"
              style={{ width: "100%", display: "block" }}
            />
          </div>
          {/* Footer */}
          <div style={{ padding: "14px 20px", borderTop: "1px solid var(--border-subtle)", display: "flex", justifyContent: "flex-end", flexShrink: 0 }}>
            <button
              className="btn btn-primary"
              onClick={() => setShowInstructions(false)}
            >
              Got it, let&apos;s go →
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: "flex", height: "100%" }}>
      {/* Left – Puzzle info + Checkpoint tabs */}
      <div style={{ width: leftWidth, flexShrink: 0, padding: 20, overflowY: "auto", borderRight: "1px solid var(--border-subtle)", background: "var(--bg-secondary)", position: "relative", display: "flex", flexDirection: "column" }}>
        {/* Drag handle */}
        <div
          onMouseDown={(e) => startDrag('left', e, leftWidth)}
          style={{
            position: "absolute", top: 0, right: -3, bottom: 0, width: 6, cursor: "ew-resize",
            background: dragType === 'left' ? 'var(--accent-blue)' : 'transparent',
            transition: 'background 0.15s', zIndex: 1,
          }}
        />

        <div className="flex items-center gap-2" style={{ marginBottom: 16 }}>
          <span className="badge badge-blue">KenKen</span>
          <span className={`badge ${puzzle.difficulty === "easy" ? "badge-emerald" : puzzle.difficulty === "hard" ? "badge-rose" : "badge-amber"}`}>{puzzle.difficulty}</span>
        </div>

        <h3 style={{ marginBottom: 8 }}>{puzzle.title}</h3>

        {/* Problem contract */}
        <div style={{ marginBottom: 16, borderRadius: "var(--radius-md)", overflow: "hidden", border: "1px solid var(--border-subtle)", background: "var(--bg-primary)", padding: 12 }}>
          <div style={{ fontSize: "0.68rem", fontWeight: 700, color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 8 }}>
            Input contract
          </div>
          <p style={{ margin: 0, color: "var(--text-secondary)", fontSize: "0.78rem", lineHeight: 1.55 }}>
            Write general KenKen functions. The tests will provide grids, cages, and cell mappings as inputs.
            Do not hardcode one puzzle.
          </p>
        </div>

        {/* Checkpoint selector */}
        <h4 style={{ order: 20, fontSize: "0.75rem", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.05em", margin: "18px 0 8px" }}>Separate Questions</h4>
        <div style={{ order: 21, display: 'flex', flexDirection: 'column', gap: 6 }}>
          {CHECKPOINT_LABELS.map((label, i) => {
            const isUnlocked = unlocked[i];
            const isActive = currentCp === i;
            const isDone = passed[i];
            return (
              <button
                key={i}
                onClick={() => isUnlocked && setCurrentCp(i)}
                disabled={!isUnlocked}
                style={{
                  display: 'flex', alignItems: 'center', gap: 10,
                  padding: '10px 12px', borderRadius: "var(--radius-sm)", border: "1px solid",
                  borderColor: isActive ? "var(--accent-blue)" : isDone ? "var(--accent-emerald)" : "var(--border-subtle)",
                  background: isActive ? "rgba(59,130,246,0.1)" : isDone ? "rgba(16,185,129,0.05)" : "var(--bg-primary)",
                  cursor: isUnlocked ? 'pointer' : 'not-allowed',
                  opacity: isUnlocked ? 1 : 0.45,
                  textAlign: 'left', width: '100%',
                  transition: 'all 0.15s',
                }}
              >
                <span style={{
                  width: 22, height: 22, borderRadius: '50%', flexShrink: 0,
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  fontSize: '0.72rem', fontWeight: 700,
                  background: isDone ? 'var(--accent-emerald)' : isActive ? 'var(--accent-blue)' : 'var(--bg-tertiary)',
                  color: isDone || isActive ? '#fff' : 'var(--text-dim)',
                }}>
                  {isDone ? 'OK' : i + 1}
                </span>
                <span style={{ fontSize: "0.84rem", color: isActive ? "var(--accent-blue)" : isDone ? "var(--accent-emerald)" : "var(--text-secondary)", fontWeight: isActive ? 600 : 500 }}>
                  {label}
                </span>
              </button>
            );
          })}
        </div>
        <p style={{ order: 22, margin: "8px 0 0", fontSize: "0.72rem", color: "var(--text-muted)", lineHeight: 1.45 }}>
          After a checkpoint passes, click the next numbered question, for example <strong>2</strong>, to continue.
        </p>

        {/* Current checkpoint instructions */}
        <div style={{
          order: 10,
          marginTop: 0,
          padding: "16px",
          background: "var(--bg-primary)",
          borderRadius: "var(--radius-md)",
          border: "1px solid var(--border-subtle)",
          boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
        }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 12 }}>
            <div>
              <div style={{ fontSize: "0.68rem", fontWeight: 700, color: "var(--accent-blue)", textTransform: "uppercase", letterSpacing: "0.08em", marginBottom: 4 }}>
                {QUESTION_PARTS[currentCp]}
              </div>
              <div style={{ fontSize: "1rem", fontWeight: 700, color: "var(--text-primary)", lineHeight: 1.3 }}>
                {CHECKPOINT_LABELS[currentCp]}
              </div>
            </div>
            <span style={{
              flexShrink: 0,
              padding: "4px 8px",
              borderRadius: 999,
              background: passed[currentCp] ? "rgba(16,185,129,0.12)" : "rgba(59,130,246,0.12)",
              color: passed[currentCp] ? "var(--accent-emerald)" : "var(--accent-blue)",
              fontSize: "0.68rem",
              fontWeight: 700,
            }}>
              Q{currentCp === 0 ? 1 : currentCp === 3 ? 3 : 2}
            </span>
          </div>

          <div style={{ marginBottom: 12 }}>
            <div style={{ fontSize: "0.68rem", fontWeight: 700, color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 6 }}>
              Objective
            </div>
            <p style={{ margin: 0, fontSize: "0.84rem", color: "var(--text-secondary)", lineHeight: 1.55 }}>
              {CHECKPOINT_DESCRIPTIONS[currentCp]}.
            </p>
          </div>

          <div>
            <div style={{ fontSize: "0.68rem", fontWeight: 700, color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 8 }}>
              What to implement
            </div>
            <ul style={{ margin: 0, padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 8 }}>
              {CHECKPOINT_REQUIREMENTS[currentCp].map((item) => (
                <li key={item} style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: "0.78rem", color: "var(--text-secondary)", lineHeight: 1.5 }}>
                  <span style={{
                    width: 16,
                    height: 16,
                    borderRadius: "50%",
                    background: "rgba(59,130,246,0.12)",
                    color: "var(--accent-blue)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                    marginTop: 2,
                    fontSize: "0.7rem",
                    fontWeight: 800,
                  }}>
                    -
                  </span>
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </div>

          {!unlocked[currentCp + 1] && !passed[currentCp] && (
            <div style={{ marginTop: 14, padding: "10px 12px", borderRadius: "var(--radius-sm)", background: "var(--bg-secondary)", border: "1px solid var(--border-subtle)", fontSize: "0.74rem", color: "var(--text-muted)", lineHeight: 1.5 }}>
              Run and pass all tests to unlock next checkpoint
            </div>
          )}
          {unlocked[currentCp + 1] && !passed[currentCp] && (
            <div style={{ marginTop: 14, padding: "10px 12px", borderRadius: "var(--radius-sm)", background: "rgba(16,185,129,0.08)", border: "1px solid rgba(16,185,129,0.18)", fontSize: "0.74rem", color: "var(--accent-emerald)", lineHeight: 1.5 }}>
              Next checkpoint unlocked!
            </div>
          )}
        </div>

        {/* Image task guidance */}
        <section style={{ order: 11, marginTop: 16 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 8 }}>
            <h4 style={{ fontSize: "0.72rem", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.07em", margin: 0 }}>
              Puzzle Notes
            </h4>
            <span style={{ fontSize: "0.68rem", color: "var(--text-dim)" }}>Inputs are provided</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{
                background: "var(--bg-primary)",
                borderRadius: "var(--radius-sm)",
                border: "1px solid var(--border-subtle)",
                overflow: "hidden",
              }}>
                <div style={{
                  padding: "6px 10px",
                  borderBottom: "1px solid var(--border-subtle)",
                  color: "var(--text-muted)",
                  fontSize: "0.66rem",
                  fontWeight: 700,
                  letterSpacing: "0.06em",
                  textTransform: "uppercase",
                }}>
                  Answer format
                </div>
                <div style={{ padding: "10px", display: "flex", flexDirection: "column", gap: 10 }}>
                  <div>
                    <div style={{ fontSize: "0.68rem", fontWeight: 700, color: "var(--text-muted)", marginBottom: 8 }}>Visual input/output</div>
                    <div style={{ display: "flex", gap: 14, alignItems: "flex-start", flexWrap: "wrap" }}>
                      <SampleGrid visual={SAMPLE_TEST_CASES[currentCp].visualInput} />
                      <SampleGrid visual={SAMPLE_TEST_CASES[currentCp].visualOutput} />
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: "0.68rem", fontWeight: 700, color: "var(--text-muted)", marginBottom: 6 }}>Sample test input</div>
                    <pre style={{
                      margin: 0,
                      padding: "10px",
                      background: "var(--bg-secondary)",
                      border: "1px solid var(--border-subtle)",
                      borderRadius: "var(--radius-sm)",
                      color: "var(--text-secondary)",
                      fontFamily: "var(--font-mono)",
                      fontSize: "0.72rem",
                      lineHeight: 1.55,
                      whiteSpace: "pre-wrap",
                      overflowWrap: "anywhere",
                    }}>{SAMPLE_TEST_CASES[currentCp].input}</pre>
                  </div>
                  <div>
                    <div style={{ fontSize: "0.68rem", fontWeight: 700, color: "var(--text-muted)", marginBottom: 6 }}>Function call</div>
                    <pre style={{
                      margin: 0,
                      padding: "10px",
                      background: "var(--bg-secondary)",
                      border: "1px solid var(--border-subtle)",
                      borderRadius: "var(--radius-sm)",
                      color: "var(--text-secondary)",
                      fontFamily: "var(--font-mono)",
                      fontSize: "0.72rem",
                      lineHeight: 1.55,
                      whiteSpace: "pre-wrap",
                      overflowWrap: "anywhere",
                    }}>{SAMPLE_TEST_CASES[currentCp].call}</pre>
                  </div>
                  <div>
                    <div style={{ fontSize: "0.68rem", fontWeight: 700, color: "var(--text-muted)", marginBottom: 6 }}>Expected output</div>
                    <pre style={{
                      margin: 0,
                      padding: "10px",
                      background: "var(--bg-secondary)",
                      border: "1px solid var(--border-subtle)",
                      borderRadius: "var(--radius-sm)",
                      color: "var(--text-secondary)",
                      fontFamily: "var(--font-mono)",
                      fontSize: "0.72rem",
                      lineHeight: 1.55,
                      whiteSpace: "pre-wrap",
                      overflowWrap: "anywhere",
                    }}>{SAMPLE_TEST_CASES[currentCp].expected}</pre>
                  </div>
                  <div>
                    <div style={{ fontSize: "0.68rem", fontWeight: 700, color: "var(--text-muted)", marginBottom: 6 }}>Cage encoding</div>
                    <pre style={{
                      margin: 0,
                      padding: "10px",
                      background: "var(--bg-secondary)",
                      border: "1px solid var(--border-subtle)",
                      borderRadius: "var(--radius-sm)",
                      color: "var(--text-secondary)",
                      fontFamily: "var(--font-mono)",
                      fontSize: "0.72rem",
                      lineHeight: 1.55,
                      whiteSpace: "pre-wrap",
                      overflowWrap: "anywhere",
                    }}>{`cages = [
  {"target": 0, "op": "+", "cells": [(0, 0), (0, 1)]},
  {"target": 0, "op": "=", "cells": [(0, 2)]},
]

# Tests will provide actual cages.
# Your functions should work for any valid cage list.`}</pre>
                  </div>
                  <div>
                    <div style={{ fontSize: "0.68rem", fontWeight: 700, color: "var(--text-muted)", marginBottom: 6 }}>Goal</div>
                    <pre style={{
                      margin: 0,
                      padding: "10px",
                      background: "var(--bg-secondary)",
                      border: "1px solid var(--border-subtle)",
                      borderRadius: "var(--radius-sm)",
                      color: "var(--text-secondary)",
                      fontFamily: "var(--font-mono)",
                      fontSize: "0.72rem",
                      lineHeight: 1.55,
                      whiteSpace: "pre-wrap",
                      overflowWrap: "anywhere",
                    }}>{`A completed n x n grid where:
- each row contains each digit from 1 through n exactly once
- each column contains each digit from 1 through n exactly once
- every cage satisfies its target and operation`}</pre>
                  </div>
                </div>
              </div>
          </div>
        </section>
      </div>

      {/* Centre – Editor */}
      <div style={{ flex: 1, display: "flex", flexDirection: "column", background: "var(--bg-primary)", minWidth: 0, position: "relative" }}>
        {/* Toolbar */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "8px 16px", borderBottom: "1px solid var(--border-subtle)", background: "var(--bg-secondary)" }}>
          <span style={{ fontFamily: "var(--font-mono)", fontSize: "0.8rem", color: "var(--text-muted)" }}>
            checkpoint_{currentCp + 1}.py
          </span>
          <div className="flex gap-2">
            <button
              className="btn btn-ghost btn-sm"
              style={{ fontSize: "0.75rem" }}
              onClick={() => setShowInstructions(true)}
            >
              Help / Rules
            </button>
            <button
              className="btn btn-secondary btn-sm"
              onClick={() => handleRun(currentCp)}
              disabled={isCurrentRunning}
            >
              {isCurrentRunning ? <><span className="spinner" style={{ width: 12, height: 12 }} /> Running…</> : '▶ Run'}
            </button>
            {currentCp === 3 && (
              <button
                className="btn btn-primary btn-sm"
                onClick={handleSubmit}
                disabled={submitted || !allPassed}
              >
                {submitted ? 'Submitted' : allPassed ? 'Submit' : 'Pass all CP4 tests'}
              </button>
            )}
          </div>
        </div>

        {/* Editor — fills remaining space above output */}
        <div style={{ flex: 1, minHeight: 0, position: 'relative' }}>
          <MonacoEditor
            height="100%"
            language="python"
            value={currentCode}
            onChange={handleCodeChange}
            theme="vs-dark"
            options={{ minimap: { enabled: false }, fontSize: 13, scrollBeyondLastLine: false, automaticLayout: true }}
          />
        </div>

        {/* Test output — always visible, draggable, anchored at bottom of centre panel */}
        <div style={{ display: 'flex', flexDirection: 'column', height: outputHeight, flexShrink: 0 }}>
          {/* Drag handle */}
          <div
            onMouseDown={(e) => startOutputDrag(e)}
            style={{
              height: 4,
              cursor: 'ns-resize',
              background: dragType === 'output' ? 'var(--accent-blue)' : 'var(--border-subtle)',
              transition: 'background 0.15s',
              flexShrink: 0,
            }}
          />
          <div
            style={{
              flex: 1,
              padding: '10px 16px',
              background: 'var(--bg-tertiary)',
              fontFamily: 'var(--font-mono)',
              fontSize: '0.8rem',
              color: currentResult
                ? currentResult.includes('All')
                  ? 'var(--accent-emerald)'
                  : currentResult.includes('failed')
                    ? 'var(--accent-rose)'
                    : 'var(--text-secondary)'
                : 'var(--text-dim)',
              whiteSpace: 'pre-wrap',
              overflowY: 'auto',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
              <span style={{ fontSize: '0.65rem', textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)' }}>Output</span>
              {currentResult && (
                <span style={{ fontSize: '0.65rem', color: currentResult.includes('All') ? 'var(--accent-emerald)' : currentResult.includes('passed') ? 'var(--accent-amber)' : 'var(--accent-rose)' }}>
                  {currentResult.includes('All') ? 'PASSED' : currentResult.includes('passed') ? 'PARTIAL' : 'FAILED'}
                </span>
              )}
            </div>
            <div>
              {currentResult || "Run your code to see test results here."}
            </div>
          </div>
        </div>
      </div>
      <div
        onMouseDown={(e) => startDrag('chat', e, chatWidth)}
        style={{
          width: 4, cursor: 'ew-resize',
          background: dragType === 'chat' ? 'var(--accent-blue)' : 'var(--border-subtle)',
          transition: 'background 0.15s', flexShrink: 0,
        }}
      />

      {/* Right – AI Chat */}
      <div style={{ width: chatWidth, flexShrink: 0, borderLeft: "1px solid var(--border-subtle)", overflow: 'hidden' }}>
        <AIChatPanel
          modelId={modelId} runId={runId} participantId={participantId}
          systemPrompt={isFaulty ? faultyKenKenSystemPrompt() : normalKenKenSystemPrompt()}
          contextInfo={`Current question: ${QUESTION_PARTS[currentCp]}\nCurrent checkpoint: ${CHECKPOINT_LABELS[currentCp]}\nDescription: ${CHECKPOINT_DESCRIPTIONS[currentCp]}\n\nCode so far:\n${currentCode}`}
        />
      </div>
    </div>
  );
}

