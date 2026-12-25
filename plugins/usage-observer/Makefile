.PHONY: build test bench clean

OUT_DIR ?= dist
PLUGIN_NAME = finops-usage-observer

build:
	@mkdir -p $(OUT_DIR)
	CGO_ENABLED=1 go build -buildmode=c-shared -ldflags="-s -w" -o $(OUT_DIR)/$(PLUGIN_NAME).so .
	sha256sum $(OUT_DIR)/$(PLUGIN_NAME).so > $(OUT_DIR)/$(PLUGIN_NAME).so.sha256

test:
	go test -v -race ./...

bench:
	go test -bench=BenchmarkUsageHandleCallback -benchmem ./...

clean:
	rm -rf $(OUT_DIR)
