package main

/*
#include <stdint.h>
#include <stdlib.h>

typedef struct {
	void* ptr;
	size_t len;
} cliproxy_buffer;

typedef int (*cliproxy_host_call_fn)(void*, const char*, const uint8_t*, size_t, cliproxy_buffer*);
typedef void (*cliproxy_host_free_fn)(void*, size_t);

typedef struct {
	uint32_t abi_version;
	void* host_ctx;
	cliproxy_host_call_fn call;
	cliproxy_host_free_fn free_buffer;
} cliproxy_host_api;

typedef int (*cliproxy_plugin_call_fn)(char*, uint8_t*, size_t, cliproxy_buffer*);
typedef void (*cliproxy_plugin_free_fn)(void*, size_t);
typedef void (*cliproxy_plugin_shutdown_fn)(void);

typedef struct {
	uint32_t abi_version;
	cliproxy_plugin_call_fn call;
	cliproxy_plugin_free_fn free_buffer;
	cliproxy_plugin_shutdown_fn shutdown;
} cliproxy_plugin_api;

extern int cliproxyPluginCall(char*, uint8_t*, size_t, cliproxy_buffer*);
extern void cliproxyPluginFree(void*, size_t);
extern void cliproxyPluginShutdown(void);

static const cliproxy_host_api* stored_host;

static void store_host_api(const cliproxy_host_api* host) {
	stored_host = host;
}
*/
import "C"

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"unsafe"
)

const (
	abiVersion         uint32 = 1
	schemaVersion      uint32 = 6 // Schema v6 preserves raw JSON responses for management.handle
	maxRPCRequestBytes        = 4 << 20
)

var usageHandleOKBytes = []byte(`{"ok":true,"result":{}}`)

type rpcEnvelope struct {
	OK     bool            `json:"ok"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *rpcError       `json:"error,omitempty"`
}

type rpcError struct {
	Code       string `json:"code"`
	Message    string `json:"message"`
	HTTPStatus int    `json:"http_status,omitempty"`
}

type lifecycleReq struct {
	ConfigYAML    []byte `json:"config_yaml"`
	SchemaVersion uint32 `json:"schema_version"`
}

type managementReq struct {
	Method string `json:"Method"`
	Path   string `json:"Path"`
}

type pluginConfigField struct {
	Name        string `json:"Name"`
	Type        string `json:"Type"`
	Default     any    `json:"Default,omitempty"`
	Description string `json:"Description"`
}

var (
	lifecycleMu sync.Mutex
	runtimeMu   sync.Mutex
	collector   *Collector
)

func main() {}

//export cliproxy_plugin_init
func cliproxy_plugin_init(host *C.cliproxy_host_api, plugin *C.cliproxy_plugin_api) (rc C.int) {
	defer func() {
		if recover() != nil {
			rc = 1
		}
	}()
	if plugin == nil {
		return 1
	}
	C.store_host_api(host)
	plugin.abi_version = C.uint32_t(abiVersion)
	plugin.call = C.cliproxy_plugin_call_fn(C.cliproxyPluginCall)
	plugin.free_buffer = C.cliproxy_plugin_free_fn(C.cliproxyPluginFree)
	plugin.shutdown = C.cliproxy_plugin_shutdown_fn(C.cliproxyPluginShutdown)
	return 0
}

//export cliproxyPluginCall
func cliproxyPluginCall(method *C.char, request *C.uint8_t, requestLen C.size_t, response *C.cliproxy_buffer) (rc C.int) {
	defer func() {
		if r := recover(); r != nil {
			writeResponse(response, errorEnvelope("plugin_panic", fmt.Sprintf("recovered panic: %v", r), 500))
			rc = 1
		}
	}()
	if response != nil {
		response.ptr = nil
		response.len = 0
	}
	if method == nil {
		writeResponse(response, errorEnvelope("invalid_method", "method is required", 400))
		return 1
	}
	if uint64(requestLen) > maxRPCRequestBytes {
		writeResponse(response, errorEnvelope("payload_too_large", "request exceeds 4 MiB limit", 413))
		return 1
	}
	var reqBytes []byte
	if request != nil && requestLen > 0 {
		reqBytes = C.GoBytes(unsafe.Pointer(request), C.int(requestLen))
	}
	raw, ok := handleRPC(C.GoString(method), reqBytes)
	writeResponse(response, raw)
	if !ok {
		return 1
	}
	return 0
}

//export cliproxyPluginFree
func cliproxyPluginFree(ptr unsafe.Pointer, _ C.size_t) {
	defer func() { _ = recover() }()
	if ptr != nil {
		C.free(ptr)
	}
}

//export cliproxyPluginShutdown
func cliproxyPluginShutdown() {
	defer func() { _ = recover() }()
	lifecycleMu.Lock()
	defer lifecycleMu.Unlock()
	runtimeMu.Lock()
	c := collector
	collector = nil
	runtimeMu.Unlock()
	if c != nil {
		c.Stop()
	}
}

func getOrInitCollector(cfg PluginConfig) *Collector {
	lifecycleMu.Lock()
	defer lifecycleMu.Unlock()

	runtimeMu.Lock()
	old := collector
	runtimeMu.Unlock()

	// Synchronously stop old collector (bounded by 2s shutdown deadline) before starting
	// the replacement so two collectors never concurrently mutate the same spool file,
	// while keeping `old` visible under runtimeMu so concurrent callers never spawn an orphan.
	if old != nil {
		old.Stop()
	}

	next := NewCollector(cfg)
	next.Start()

	runtimeMu.Lock()
	collector = next
	runtimeMu.Unlock()
	return next
}

func currentCollector() *Collector {
	runtimeMu.Lock()
	defer runtimeMu.Unlock()
	if collector == nil {
		collector = NewCollector(defaultPluginConfig())
		collector.Start()
	}
	return collector
}

func registrationPayload() ([]byte, bool) {
	res := map[string]any{
		"schema_version": schemaVersion,
		"metadata": map[string]any{
			"Name":             "finops-usage-observer",
			"Version":          PluginVersion,
			"Author":           "CLIProxyAPI FinOps",
			"GitHubRepository": "https://github.com/mctlisboa/cliproxyapi-finops-console",
			"Logo":             "",
			"ConfigFields": []pluginConfigField{
				{Name: "analytics_endpoint", Type: "string", Default: "http://127.0.0.1:8319", Description: "Base URL of the independent FinOps Analytics Service"},
				{Name: "analytics_token_env", Type: "string", Default: "FINOPS_ANALYTICS_TOKEN", Description: "Environment variable name holding the Analytics Service bearer token"},
				{Name: "hmac_salt_env", Type: "string", Default: "FINOPS_HMAC_SALT", Description: "Environment variable name holding the 32-byte HMAC-SHA256 client key salt"},
				{Name: "proxy_instance_id", Type: "string", Default: "proxy-primary", Description: "Stable identifier for this CLIProxyAPI instance"},
				{Name: "spool_dir", Type: "string", Default: "", Description: "Local directory for bounded NDJSON outage spooling"},
				{Name: "max_spool_mb", Type: "integer", Default: 64, Description: "Maximum local spool size in MiB during analytics outages"},
				{Name: "buffer_size", Type: "integer", Default: 16384, Description: "In-memory ring buffer capacity"},
				{Name: "flush_interval_ms", Type: "integer", Default: 1500, Description: "Batch flush interval in milliseconds"},
			},
		},
		"capabilities": map[string]any{
			"usage_plugin":   true,
			"management_api": true,
		},
	}
	return okEnvelope(res), true
}

func handleRPC(method string, reqBytes []byte) ([]byte, bool) {
	switch method {
	case "plugin.register", "plugin.reconfigure":
		var lr lifecycleReq
		_ = json.Unmarshal(reqBytes, &lr)
		cfg := parsePluginConfigYAML(lr.ConfigYAML)
		getOrInitCollector(cfg)
		return registrationPayload()

	case "plugin.quiesce", "plugin.shutdown":
		cliproxyPluginShutdown()
		return usageHandleOKBytes, true

	case "usage.handle":
		var rec UpstreamUsageRecord
		if err := json.Unmarshal(reqBytes, &rec); err != nil {
			// Never disrupt inference traffic even on malformed payloads
			return usageHandleOKBytes, true
		}
		currentCollector().Enqueue(rec)
		return usageHandleOKBytes, true

	case "management.register":
		res := map[string]any{
			"routes": []map[string]any{
				{
					"Method":      http.MethodGet,
					"Path":        "finops-usage-observer/health",
					"Description": "FinOps Usage Observer collector health, buffer depth, spool bytes, and callback latency",
				},
			},
		}
		return okEnvelope(res), true

	case "management.handle":
		var mreq managementReq
		_ = json.Unmarshal(reqBytes, &mreq)
		cleanPath := strings.Trim(mreq.Path, "/")
		if cleanPath != "" && !strings.HasSuffix(cleanPath, "finops-usage-observer/health") {
			notFoundBody, _ := json.Marshal(map[string]string{"error": "route not found"})
			return okEnvelope(map[string]any{
				"StatusCode": http.StatusNotFound,
				"Headers":    map[string][]string{"Content-Type": {"application/json"}},
				"Body":       notFoundBody,
			}), true
		}
		snap := currentCollector().HealthSnapshot()
		bodyBytes, _ := json.Marshal(snap)
		res := map[string]any{
			"StatusCode": http.StatusOK,
			"Headers": map[string][]string{
				"Content-Type": {"application/json"},
			},
			"Body": bodyBytes,
		}
		return okEnvelope(res), true

	default:
		return errorEnvelope("unknown_method", "unsupported method: "+method, 404), false
	}
}

func okEnvelope(v any) []byte {
	resBytes, _ := json.Marshal(v)
	raw, _ := json.Marshal(rpcEnvelope{OK: true, Result: json.RawMessage(resBytes)})
	return raw
}

func errorEnvelope(code, msg string, status int) []byte {
	raw, _ := json.Marshal(rpcEnvelope{
		OK:    false,
		Error: &rpcError{Code: code, Message: msg, HTTPStatus: status},
	})
	return raw
}

func writeResponse(response *C.cliproxy_buffer, raw []byte) {
	if response == nil || len(raw) == 0 {
		return
	}
	ptr := C.CBytes(raw)
	if ptr == nil {
		return
	}
	response.ptr = ptr
	response.len = C.size_t(len(raw))
}
