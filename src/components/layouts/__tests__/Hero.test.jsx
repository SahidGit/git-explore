import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Hero, { formatElapsed } from '../Hero';
import * as githubService from '../../../services/githubService';

describe('Hero formatElapsed', () => {
  it('formats sub-minute durations as "just now"', () => {
    expect(formatElapsed(0)).toBe('just now');
    expect(formatElapsed(59 * 1000)).toBe('just now');
  });

  it('formats minute durations accurately', () => {
    expect(formatElapsed(60 * 1000)).toBe('1m ago');
    expect(formatElapsed(45 * 60 * 1000)).toBe('45m ago');
  });

  it('formats hour durations accurately instead of returning 0h ago', () => {
    expect(formatElapsed(60 * 60 * 1000)).toBe('1h ago');
    expect(formatElapsed(2 * 60 * 60 * 1000)).toBe('2h ago');
    expect(formatElapsed(23 * 60 * 60 * 1000)).toBe('23h ago');
  });

  it('formats day durations accurately', () => {
    expect(formatElapsed(24 * 60 * 60 * 1000)).toBe('1 day ago');
    expect(formatElapsed(72 * 60 * 60 * 1000)).toBe('3 days ago');
  });
});

describe('Hero signal telemetry UI', () => {
  let container;
  let root;

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    vi.spyOn(githubService, 'getMonthlyTopRepositories').mockResolvedValue([]);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    container.remove();
    vi.restoreAllMocks();
  });

  it('displays formatted elapsed hours in the Measured Growth modal for stored snapshots', async () => {
    const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
    localStorage.setItem(
      'exploregit_repo_snapshots_v1',
      JSON.stringify({
        'vllm-project/vllm': {
          firstStars: 38500,
          firstSeen: twoHoursAgo,
          lastChecked: twoHoursAgo,
        },
      })
    );

    await act(async () => {
      root = createRoot(container);
      root.render(
        <MemoryRouter>
          <Hero onExplore={() => {}} />
        </MemoryRouter>
      );
    });

    const signalButton = container.querySelector('button[title*="Why this repository is trending"]');
    expect(signalButton).not.toBeNull();
    expect(signalButton.textContent).toContain('+100');

    await act(async () => {
      signalButton.click();
    });

    expect(container.textContent).toContain('Since first visit (2h ago)');
    expect(container.textContent).not.toContain('0h ago');
  });
});
