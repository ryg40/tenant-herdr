# Counts what one `list` of the reader takes: the entries taken from the
# directory iterator, and the records read for a row. For the limit test:
# `python3 -I -B count_entries.py READER`, with HOME set to a scratch home.
import importlib.util
import json
import os
import sys

spec = importlib.util.spec_from_file_location("walkr_read", sys.argv[1])
reader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader)

taken = 0
records = 0
scandir = os.scandir
read_file = reader.read_file


class Counted:
    """The directory iterator, counting each entry taken from it."""

    def __init__(self, entries):
        self.entries = entries

    def __enter__(self):
        return self

    def __exit__(self, *error):
        self.entries.close()

    def __iter__(self):
        return self

    def __next__(self):
        global taken
        entry = next(self.entries)
        taken += 1
        return entry


def counted_read(name, folder, limit, prefix, **options):
    global records
    if name == reader.RECORD and prefix == reader.PREFIX:
        records += 1
    return read_file(name, folder, limit, prefix, **options)


os.scandir = lambda path: Counted(scandir(path))
reader.read_file = counted_read
reply = reader.list_sessions()
print(json.dumps({"taken": taken, "records": records, "state": reply["state"]}))
