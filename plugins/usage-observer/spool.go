package main

import (
	"bufio"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"sync"
)

// DiskSpool provides bounded NDJSON persistence when the Analytics Service is unreachable.
type DiskSpool struct {
	mu       sync.Mutex
	filePath string
	maxBytes int64
}

func NewDiskSpool(dir string, maxMB int) *DiskSpool {
	if maxMB <= 0 {
		maxMB = 64
	}
	if dir == "" {
		if tmpDir, err := os.MkdirTemp("", "cliproxy-finops-spool-*"); err == nil {
			dir = tmpDir
		} else {
			dir = filepath.Join(os.TempDir(), "cliproxy-finops-spool")
		}
	}
	_ = os.MkdirAll(dir, 0o700)
	return &DiskSpool{
		filePath: filepath.Join(dir, "usage-spool.ndjson"),
		maxBytes: int64(maxMB) * 1024 * 1024,
	}
}

func (s *DiskSpool) SizeBytes() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	fi, err := os.Stat(s.filePath)
	if err != nil {
		return 0
	}
	return fi.Size()
}

// Append writes events to the spool file up to maxBytes. Returns how many events were dropped due to cap.
func (s *DiskSpool) Append(events []NormalizedEvent) (dropped int64) {
	if len(events) == 0 {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	var currentSize int64
	if fi, err := os.Stat(s.filePath); err == nil {
		currentSize = fi.Size()
	}

	f, err := os.OpenFile(s.filePath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return int64(len(events))
	}
	defer f.Close()

	for _, ev := range events {
		line, mErr := json.Marshal(ev)
		if mErr != nil {
			dropped++
			continue
		}
		line = append(line, '\n')
		if currentSize+int64(len(line)) > s.maxBytes {
			dropped++
			continue
		}
		n, wErr := f.Write(line)
		if wErr != nil {
			dropped++
			continue
		}
		currentSize += int64(n)
	}
	_ = f.Sync()
	return dropped
}

// Drain streams batches from the spool file without loading the entire 64 MiB spool into RAM.
// On partial failure, only the unsent byte tail is atomically rewritten to the spool file.
func (s *DiskSpool) Drain(batchSize int, sendFn func([]NormalizedEvent) error) (replayed int64, droppedCorrupt int64, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	f, openErr := os.Open(s.filePath)
	if openErr != nil {
		if os.IsNotExist(openErr) {
			return 0, 0, nil
		}
		return 0, 0, openErr
	}

	if batchSize <= 0 {
		batchSize = 128
	}

	reader := bufio.NewReaderSize(f, 64*1024)
	batch := make([]NormalizedEvent, 0, batchSize)
	var committedOffset int64
	var currentOffset int64

	flushBatch := func() error {
		if len(batch) == 0 {
			return nil
		}
		if sendErr := sendFn(batch); sendErr != nil {
			return sendErr
		}
		replayed += int64(len(batch))
		committedOffset = currentOffset
		batch = batch[:0]
		return nil
	}

	var sendErr error
	for {
		line, readErr := reader.ReadBytes('\n')
		if len(line) > 0 {
			currentOffset += int64(len(line))
			var ev NormalizedEvent
			if jErr := json.Unmarshal(line, &ev); jErr != nil {
				droppedCorrupt++
			} else {
				batch = append(batch, ev)
				if len(batch) >= batchSize {
					if sendErr = flushBatch(); sendErr != nil {
						break
					}
				}
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			sendErr = readErr
			break
		}
	}

	if sendErr == nil && len(batch) > 0 {
		sendErr = flushBatch()
	}

	if sendErr == nil {
		_ = f.Close()
		_ = os.Remove(s.filePath)
		return replayed, droppedCorrupt, nil
	}

	// Preserve exact unsent byte tail only when at least one batch actually committed
	if committedOffset > 0 {
		if _, seekErr := f.Seek(committedOffset, io.SeekStart); seekErr == nil {
			s.rewriteTailLocked(f)
		}
	}
	_ = f.Close()
	return replayed, droppedCorrupt, sendErr
}

func (s *DiskSpool) rewriteTailLocked(src *os.File) {
	tmp := s.filePath + ".tmp"
	dst, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return
	}
	if _, cpErr := io.Copy(dst, src); cpErr != nil {
		_ = dst.Close()
		_ = os.Remove(tmp)
		return
	}
	if syncErr := dst.Sync(); syncErr != nil {
		_ = dst.Close()
		_ = os.Remove(tmp)
		return
	}
	_ = dst.Close()
	_ = os.Rename(tmp, s.filePath)
}
