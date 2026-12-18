// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
)

// Queue is the local append-only store (queue.jsonl, one Record per line).
// Records are queued before any network attempt and removed only after
// the server answers 2xx, so offline periods, crashes and reboots lose
// nothing that was observed. All methods are safe for concurrent use by
// the polling goroutine (Append) and the sender goroutine (Peek/Remove).
type Queue struct {
	mu       sync.Mutex
	path     string
	maxLines int
	lines    int
	logger   *log.Logger
}

// OpenQueue opens (creating if needed) queue.jsonl in dir and counts
// any records left pending by a previous run.
func OpenQueue(dir string, maxLines int, logger *log.Logger) (*Queue, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("create queue dir: %w", err)
	}
	q := &Queue{path: filepath.Join(dir, "queue.jsonl"), maxLines: maxLines, logger: logger}
	lines, err := q.readLines()
	if err != nil {
		return nil, err
	}
	q.lines = len(lines)
	if q.lines > 0 && logger != nil {
		logger.Printf("queue: %d record(s) pending from previous run", q.lines)
	}
	return q, nil
}

// Path returns the queue file path, for log messages.
func (q *Queue) Path() string { return q.path }

// Len returns the number of lines currently queued.
func (q *Queue) Len() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.lines
}

// Append writes one record and fsyncs. Records are infrequent (changes
// only, plus a split cut every few minutes), so the fsync cost is noise
// and a power cut cannot take queued records with it.
func (q *Queue) Append(rec Record) error {
	data, err := json.Marshal(rec)
	if err != nil {
		return fmt.Errorf("marshal record: %w", err)
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	f, err := os.OpenFile(q.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return fmt.Errorf("open queue: %w", err)
	}
	if _, err := f.Write(append(data, '\n')); err != nil {
		f.Close()
		return fmt.Errorf("append queue: %w", err)
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return fmt.Errorf("sync queue: %w", err)
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("close queue: %w", err)
	}
	q.lines++
	if q.maxLines > 0 && q.lines > q.maxLines {
		drop := q.lines - q.maxLines
		if q.logger != nil {
			q.logger.Printf("queue: cap %d exceeded, dropping %d oldest record(s)", q.maxLines, drop)
		}
		if err := q.removeFirstLocked(drop); err != nil {
			return err
		}
	}
	return nil
}

// Peek returns up to limit records from the head of the queue without
// removing them, plus the number of physical lines they occupy. Corrupt
// lines (partial write during a power cut) are counted in lines and
// skipped, so RemoveFirst(lines) after a successful send also clears
// them instead of wedging the queue forever.
func (q *Queue) Peek(limit int) (records []Record, lines int, err error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	all, err := q.readLines()
	if err != nil {
		return nil, 0, err
	}
	for _, line := range all {
		if len(records) >= limit {
			break
		}
		lines++
		if len(line) == 0 {
			continue
		}
		var rec Record
		if err := json.Unmarshal(line, &rec); err != nil {
			if q.logger != nil {
				q.logger.Printf("queue: dropping corrupt line: %v", err)
			}
			continue
		}
		records = append(records, rec)
	}
	return records, lines, nil
}

// RemoveFirst deletes the first n physical lines. Called only after the
// server has accepted the corresponding batch (2xx).
func (q *Queue) RemoveFirst(n int) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.removeFirstLocked(n)
}

// removeFirstLocked is RemoveFirst for callers already holding q.mu.
func (q *Queue) removeFirstLocked(n int) error {
	if n <= 0 {
		return nil
	}
	all, err := q.readLines()
	if err != nil {
		return err
	}
	if n > len(all) {
		n = len(all)
	}
	rest := all[n:]
	if err := q.writeLines(rest); err != nil {
		return err
	}
	q.lines = len(rest)
	return nil
}

// readLines returns the queue file's lines; a missing file is
// an empty queue.
func (q *Queue) readLines() ([][]byte, error) {
	f, err := os.Open(q.path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("open queue: %w", err)
	}
	defer f.Close()
	var lines [][]byte
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for sc.Scan() {
		line := sc.Bytes()
		cp := make([]byte, len(line))
		copy(cp, line)
		lines = append(lines, cp)
	}
	if err := sc.Err(); err != nil {
		return nil, fmt.Errorf("read queue: %w", err)
	}
	return lines, nil
}

// writeLines replaces the queue file atomically (temp file + rename), so
// a crash mid-rewrite leaves either the old or the new file, never a
// truncated mix. os.Rename replaces an existing destination on Windows
// as well (MoveFileEx with MOVEFILE_REPLACE_EXISTING).
func (q *Queue) writeLines(lines [][]byte) error {
	tmp := q.path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return fmt.Errorf("open queue tmp: %w", err)
	}
	w := bufio.NewWriter(f)
	for _, line := range lines {
		if _, err := w.Write(line); err != nil {
			f.Close()
			return fmt.Errorf("write queue tmp: %w", err)
		}
		if err := w.WriteByte('\n'); err != nil {
			f.Close()
			return fmt.Errorf("write queue tmp: %w", err)
		}
	}
	if err := w.Flush(); err != nil {
		f.Close()
		return fmt.Errorf("flush queue tmp: %w", err)
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return fmt.Errorf("sync queue tmp: %w", err)
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("close queue tmp: %w", err)
	}
	if err := os.Rename(tmp, q.path); err != nil {
		return fmt.Errorf("replace queue: %w", err)
	}
	return nil
}
