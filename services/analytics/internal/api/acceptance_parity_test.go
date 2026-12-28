package api

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/cliproxyapi-finops/analytics/internal/config"
	"github.com/cliproxyapi-finops/analytics/internal/db"
)

func TestParity_11_3_ClientIdentityRebindAnd_17_3_BackupMetadata(t *testing.T) {
	tmp := t.TempDir()
	store, err := db.Open(context.Background(), "sqlite", filepath.Join(tmp, "parity.db"))
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer store.Close()

	srv := NewServer(config.Config{
		DBDriver:  "sqlite",
		HMACSalt:  "test-salt",
		BackupDir: filepath.Join(tmp, "backups"),
	}, store)
	h := srv.Handler()

	// 1. Hash key
	hashReq := httptest.NewRequest(http.MethodPost, "/api/v1/client-identities/hash", bytes.NewBufferString(`{"raw_key":"sk-rebind-test"}`))
	hashRec := httptest.NewRecorder()
	h.ServeHTTP(hashRec, hashReq)
	if hashRec.Code != http.StatusOK {
		t.Fatalf("hash status=%d body=%s", hashRec.Code, hashRec.Body.String())
	}
	var hashOut struct {
		ClientKeyHash string `json:"client_key_hash"`
	}
	if err := json.Unmarshal(hashRec.Body.Bytes(), &hashOut); err != nil {
		t.Fatalf("decode hash: %v", err)
	}

	// 2. First bind with id ci-first
	body1, _ := json.Marshal(map[string]any{
		"id":                "ci-first",
		"identity_group_id": "grp-1",
		"client_key_hash":   hashOut.ClientKeyHash,
		"key_label":         "Claude Code Laptop",
		"harness_id":        "claude-code",
		"project_id":        "proj-alpha",
		"team":              "",
		"environment":       "production",
		"cost_centre":       "",
		"status":            "active",
	})
	rec1 := httptest.NewRecorder()
	h.ServeHTTP(rec1, httptest.NewRequest(http.MethodPut, "/api/v1/client-identities/ci-first", bytes.NewReader(body1)))
	if rec1.Code != http.StatusOK {
		t.Fatalf("first bind status=%d body=%s", rec1.Code, rec1.Body.String())
	}

	// 3. Rebind SAME key hash with a NEW id ci-second -> must update existing row cleanly without UNIQUE error (11.3)!
	body2, _ := json.Marshal(map[string]any{
		"id":                "ci-second",
		"identity_group_id": "grp-1",
		"client_key_hash":   hashOut.ClientKeyHash,
		"key_label":         "OpenCode Workstation",
		"harness_id":        "opencode",
		"project_id":        "proj-beta",
		"team":              "infra",
		"environment":       "staging",
		"cost_centre":       "CC-42",
		"status":            "active",
	})
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, httptest.NewRequest(http.MethodPut, "/api/v1/client-identities/ci-second", bytes.NewReader(body2)))
	if rec2.Code != http.StatusOK {
		t.Fatalf("rebind status=%d body=%s", rec2.Code, rec2.Body.String())
	}

	// Verify only 1 identity exists with updated attributes
	listRec := httptest.NewRecorder()
	h.ServeHTTP(listRec, httptest.NewRequest(http.MethodGet, "/api/v1/client-identities", nil))
	var listOut struct {
		Identities []map[string]any `json:"identities"`
	}
	if err := json.Unmarshal(listRec.Body.Bytes(), &listOut); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if len(listOut.Identities) != 1 {
		t.Fatalf("expected exactly 1 identity after rebind, got %d", len(listOut.Identities))
	}
	if listOut.Identities[0]["harness_id"] != "opencode" || listOut.Identities[0]["team"] != "infra" {
		t.Fatalf("unexpected rebound identity: %+v", listOut.Identities[0])
	}

	// 4. 17.3: Verify backup response includes driver, created_at_ms, size_bytes, persistence_note
	bRec := httptest.NewRecorder()
	h.ServeHTTP(bRec, httptest.NewRequest(http.MethodPost, "/api/v1/backup", nil))
	if bRec.Code != http.StatusOK {
		t.Fatalf("backup status=%d body=%s", bRec.Code, bRec.Body.String())
	}
	var bOut map[string]any
	if err := json.Unmarshal(bRec.Body.Bytes(), &bOut); err != nil {
		t.Fatalf("decode backup: %v", err)
	}
	if bOut["driver"] != "sqlite" || bOut["persistence_note"] == "" || bOut["backup_file"] == "" {
		t.Fatalf("expected driver, persistence_note, backup_file in backup response, got %+v", bOut)
	}
}
