import 'package:flutter/material.dart';

import '../invite/invite_parser.dart';

class JoinScreen extends StatefulWidget {
  const JoinScreen({
    super.key,
    required this.onJoin,
    this.initialInvite,
    this.busy = false,
  });
  final Future<void> Function(InviteDetails invite) onJoin;
  final String? initialInvite;
  final bool busy;

  @override
  State<JoinScreen> createState() => _JoinScreenState();
}

class _JoinScreenState extends State<JoinScreen> {
  late final TextEditingController _invite = TextEditingController(
    text: widget.initialInvite ?? '',
  );
  final TextEditingController _backend = TextEditingController();
  bool _rewrite = true;
  String? _error;
  InviteDetails? _parsed;

  @override
  void initState() {
    super.initState();
    if (_invite.text.isNotEmpty) _derive();
  }

  void _derive() {
    try {
      final parsed = InviteParser.parse(
        _invite.text,
        rewriteEmulatorLocalhost: _rewrite,
      );
      _parsed = parsed;
      _backend.text = parsed.backend.toString();
      _error = null;
    } on InviteParseException catch (error) {
      _parsed = null;
      _error = error.message;
    }
    if (mounted) setState(() {});
  }

  Future<void> _submit() async {
    _derive();
    final parsed = _parsed;
    if (parsed == null) return;
    try {
      final backend = InviteParser.parseBackend(
        _backend.text,
        rewriteEmulatorLocalhost: _rewrite,
      );
      final safeInvite = parsed.copyWith(backend: backend);
      _invite.clear();
      _parsed = null;
      await widget.onJoin(safeInvite);
    } on InviteParseException catch (error) {
      setState(() => _error = error.message);
    }
  }

  @override
  void dispose() {
    _invite.dispose();
    _backend.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    body: SafeArea(
      child: Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(24),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 560),
            child: Card(
              child: Padding(
                padding: const EdgeInsets.all(24),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    const Icon(
                      Icons.connected_tv_rounded,
                      size: 54,
                      color: Color(0xff7c9cff),
                    ),
                    const SizedBox(height: 16),
                    Text(
                      'Watch Together',
                      textAlign: TextAlign.center,
                      style: Theme.of(context).textTheme.headlineMedium,
                    ),
                    const SizedBox(height: 8),
                    Text(
                      'Chrome sekmesindeki filmi birlikte izlemek için davet bağlantısını yapıştırın.',
                      textAlign: TextAlign.center,
                      style: Theme.of(context).textTheme.bodyMedium,
                    ),
                    const SizedBox(height: 28),
                    TextField(
                      key: const Key('inviteField'),
                      controller: _invite,
                      minLines: 2,
                      maxLines: 4,
                      autocorrect: false,
                      enableSuggestions: false,
                      decoration: const InputDecoration(
                        labelText: 'Davet bağlantısı',
                        hintText: 'https://…/join/…#token=…',
                        prefixIcon: Icon(Icons.link),
                      ),
                      onChanged: (_) => _derive(),
                    ),
                    const SizedBox(height: 16),
                    TextField(
                      key: const Key('backendField'),
                      controller: _backend,
                      autocorrect: false,
                      keyboardType: TextInputType.url,
                      decoration: const InputDecoration(
                        labelText: 'Backend adresi',
                        prefixIcon: Icon(Icons.dns_outlined),
                      ),
                    ),
                    SwitchListTile.adaptive(
                      contentPadding: EdgeInsets.zero,
                      title: const Text(
                        'Android emülatörü localhost düzeltmesi',
                      ),
                      subtitle: const Text('localhost / 127.0.0.1 → 10.0.2.2'),
                      value: _rewrite,
                      onChanged: widget.busy
                          ? null
                          : (value) {
                              setState(() => _rewrite = value);
                              if (_invite.text.isNotEmpty) _derive();
                            },
                    ),
                    if (_error != null)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 12),
                        child: Text(
                          _error!,
                          key: const Key('joinError'),
                          style: TextStyle(
                            color: Theme.of(context).colorScheme.error,
                          ),
                        ),
                      ),
                    FilledButton.icon(
                      key: const Key('joinButton'),
                      onPressed: widget.busy ? null : _submit,
                      icon: widget.busy
                          ? const SizedBox.square(
                              dimension: 18,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            )
                          : const Icon(Icons.play_arrow_rounded),
                      label: Text(widget.busy ? 'Bağlanıyor…' : 'Odaya katıl'),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}
