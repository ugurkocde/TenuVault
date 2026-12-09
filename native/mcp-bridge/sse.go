package main

import (
	"bufio"
	"io"
	"strings"
)

// bridgeSSEEvent is one dispatched Server-Sent Event. Data holds the
// joined data fields, which for MCP carry one JSON-RPC message each.
type bridgeSSEEvent struct {
	ID   string
	Data string
}

// bridgeReadSSEEvents streams events until the body closes. It follows
// the SSE line rules the MCP Streamable HTTP transport relies on:
// fields end at a blank line and a leading space in a value is dropped.
// An event is only dispatched at that blank line: an unterminated
// partial event at EOF is dropped, never emitted, per the SSE spec.
func bridgeReadSSEEvents(body io.Reader, onEvent func(bridgeSSEEvent)) error {
	lineReader := bufio.NewReaderSize(body, 32*1024)
	var dataLines []string
	eventID := ""
	dispatchEvent := func() {
		if len(dataLines) == 0 {
			return
		}
		onEvent(bridgeSSEEvent{ID: eventID, Data: strings.Join(dataLines, "\n")})
		dataLines = nil
	}
	for {
		rawLine, readErr := lineReader.ReadString('\n')
		if readErr != nil {
			// EOF or a transport error ends the stream. Whatever was
			// buffered since the last blank line (plus any final line
			// without its newline) is a partial event: drop it.
			if readErr == io.EOF {
				return nil
			}
			return readErr
		}
		line := strings.TrimSuffix(strings.TrimSuffix(rawLine, "\n"), "\r")
		switch {
		case line == "":
			dispatchEvent()
		case strings.HasPrefix(line, ":"):
			// Comment line, used as a keep-alive by some servers.
		default:
			fieldName, fieldValue, hasValue := strings.Cut(line, ":")
			if hasValue {
				fieldValue = strings.TrimPrefix(fieldValue, " ")
			}
			switch fieldName {
			case "data":
				dataLines = append(dataLines, fieldValue)
			case "id":
				eventID = fieldValue
			}
		}
	}
}
