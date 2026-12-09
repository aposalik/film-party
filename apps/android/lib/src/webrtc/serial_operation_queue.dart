class SerialOperationQueue {
  Future<void> _tail = Future<void>.value();

  Future<void> get idle => _tail;

  Future<T> run<T>(Future<T> Function() operation) {
    final result = _tail.then((_) => operation(), onError: (_) => operation());
    _tail = result.then<void>((_) {}, onError: (_) {});
    return result;
  }
}
