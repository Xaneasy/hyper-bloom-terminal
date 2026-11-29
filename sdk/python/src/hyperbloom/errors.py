class HbtError(Exception):
    """Error body from the local API (the HbtError wire shape) plus the HTTP status."""

    def __init__(self, kind, message, retryable=False, status=None):
        super().__init__(f"{kind}: {message}")
        self.kind, self.message, self.retryable, self.status = kind, message, retryable, status


class NotRunningError(HbtError):
    def __init__(self, message="Hyper Bloom Terminal is not running: start the app and retry"):
        super().__init__("not_running", message, True)


class UnauthorizedError(HbtError):
    pass
