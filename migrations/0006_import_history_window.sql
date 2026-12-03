-- Keep history derivation range reads off the rest of the import ledger.
CREATE INDEX import_records_history_window ON import_records (kind, timestamp);
