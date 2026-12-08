import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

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
  String? _credentialInvite;
  InviteDetails? _parsed;

  @override
  void initState() {
    super.initState();
    _credentialInvite = widget.initialInvite;
    if (_invite.text.isNotEmpty) _derive();
  }

  void _derive([String? invite]) {
    final source = invite ?? _credentialInvite ?? _invite.text;
    try {
      final parsed = InviteParser.parse(
        source,
        rewriteEmulatorLocalhost: _rewrite,
      );
      _parsed = parsed;
      _backend.text = parsed.backend.toString();
      _error = null;
      final withoutFragment = Uri.parse(source)
          .replace(fragment: '')
          .toString();
      final sanitized = withoutFragment.endsWith('#')
          ? withoutFragment.substring(0, withoutFragment.length - 1)
          : withoutFragment;
      if (_invite.text != sanitized) _invite.text = sanitized;
    } on InviteParseException catch (error) {
      _parsed = null;
      _error = error.message;
    }
    if (mounted) setState(() {});
  }

  Future<void> _pasteFromClipboard() async {
    final data = await Clipboard.getData(Clipboard.kTextPlain);
    final text = data?.text?.trim();
    if (text == null || text.isEmpty || !mounted) return;
    _credentialInvite = text;
    _invite.text = text;
    _derive(text);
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
      _credentialInvite = null;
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
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Scaffold(
      body: Container(
        decoration: BoxDecoration(
          gradient: RadialGradient(
            center: const Alignment(0, -0.55),
            radius: 1.1,
            colors: [
              const Color(0xff6366f1).withValues(alpha: 0.2),
              const Color(0xff07090e),
            ],
          ),
        ),
        child: SafeArea(
          child: Center(
            child: SingleChildScrollView(
              padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 24),
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 520),
                child: Card(
                  child: Padding(
                    padding: const EdgeInsets.all(24),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Center(
                          child: Container(
                            width: 64,
                            height: 64,
                            decoration: BoxDecoration(
                              borderRadius: BorderRadius.circular(20),
                              gradient: const LinearGradient(
                                begin: Alignment.topLeft,
                                end: Alignment.bottomRight,
                                colors: [Color(0xff7c9cff), Color(0xff8b5cf6)],
                              ),
                              boxShadow: [
                                BoxShadow(
                                  color: const Color(0xff6366f1)
                                      .withValues(alpha: 0.35),
                                  blurRadius: 24,
                                  offset: const Offset(0, 8),
                                ),
                              ],
                            ),
                            child: const Icon(
                              Icons.connected_tv_rounded,
                              size: 32,
                              color: Colors.white,
                            ),
                          ),
                        ),
                        const SizedBox(height: 18),
                        Text(
                          'Watch Together',
                          textAlign: TextAlign.center,
                          style: theme.textTheme.headlineMedium?.copyWith(
                            fontWeight: FontWeight.w700,
                            letterSpacing: -0.4,
                          ),
                        ),
                        const SizedBox(height: 6),
                        Text(
                          'Chrome sekmesindeki yayına katılmak için davet bağlantısını yapıştırın.',
                          textAlign: TextAlign.center,
                          style: theme.textTheme.bodyMedium?.copyWith(
                            color: Colors.white.withValues(alpha: 0.68),
                            height: 1.4,
                          ),
                        ),
                        const SizedBox(height: 24),
                        TextField(
                          key: const Key('inviteField'),
                          controller: _invite,
                          minLines: 2,
                          maxLines: 3,
                          autocorrect: false,
                          enableSuggestions: false,
                          decoration: InputDecoration(
                            labelText: 'Davet bağlantısı',
                            hintText: 'https://…/join/…#token=…',
                            prefixIcon: const Icon(Icons.link_rounded),
                            suffixIcon: IconButton(
                              tooltip: 'Panodan yapıştır',
                              onPressed: widget.busy
                                  ? null
                                  : _pasteFromClipboard,
                              icon: const Icon(Icons.content_paste_rounded),
                            ),
                          ),
                          onChanged: (value) {
                            _credentialInvite = value;
                            _derive(value);
                          },
                        ),
                        if (_parsed != null) ...[
                          const SizedBox(height: 10),
                          Container(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 12,
                              vertical: 8,
                            ),
                            decoration: BoxDecoration(
                              color: const Color(0xff34d399)
                                  .withValues(alpha: 0.12),
                              borderRadius: BorderRadius.circular(12),
                              border: Border.all(
                                color: const Color(0xff34d399)
                                    .withValues(alpha: 0.3),
                              ),
                            ),
                            child: Row(
                              children: [
                                const Icon(
                                  Icons.check_circle_rounded,
                                  size: 16,
                                  color: Color(0xff34d399),
                                ),
                                const SizedBox(width: 8),
                                Expanded(
                                  child: Text(
                                    'Davet doğrulandı • Oda ${_parsed!.roomId.substring(0, 8)}',
                                    style: const TextStyle(
                                      fontSize: 12.5,
                                      fontWeight: FontWeight.w500,
                                      color: Color(0xff6ee7b7),
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ],
                        const SizedBox(height: 16),
                        Material(
                          color: const Color(0xff0b0e17),
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(16),
                            side: BorderSide(
                              color: Colors.white.withValues(alpha: 0.07),
                            ),
                          ),
                          clipBehavior: Clip.antiAlias,
                          child: Padding(
                            padding: const EdgeInsets.fromLTRB(14, 14, 14, 6),
                            child: Column(
                              children: [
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
                                const SizedBox(height: 4),
                                SwitchListTile.adaptive(
                                  contentPadding: const EdgeInsets.symmetric(
                                    horizontal: 2,
                                  ),
                                  title: const Text(
                                    'Emülatör localhost yönlendirmesi',
                                    style: TextStyle(fontSize: 13.5),
                                  ),
                                  subtitle: Text(
                                    'localhost / 127.0.0.1 → 10.0.2.2',
                                    style: TextStyle(
                                      fontSize: 12,
                                      color: Colors.white.withValues(
                                        alpha: 0.55,
                                      ),
                                    ),
                                  ),
                                  value: _rewrite,
                                  onChanged: widget.busy
                                      ? null
                                      : (value) {
                                          setState(() => _rewrite = value);
                                          if (_invite.text.isNotEmpty) {
                                            _derive();
                                          }
                                        },
                                ),
                              ],
                            ),
                          ),
                        ),
                        if (_error != null) ...[
                          const SizedBox(height: 14),
                          Container(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 12,
                              vertical: 10,
                            ),
                            decoration: BoxDecoration(
                              color: theme.colorScheme.error.withValues(
                                alpha: 0.12,
                              ),
                              borderRadius: BorderRadius.circular(12),
                              border: Border.all(
                                color: theme.colorScheme.error.withValues(
                                  alpha: 0.35,
                                ),
                              ),
                            ),
                            child: Row(
                              children: [
                                Icon(
                                  Icons.error_outline_rounded,
                                  size: 18,
                                  color: theme.colorScheme.error,
                                ),
                                const SizedBox(width: 8),
                                Expanded(
                                  child: Text(
                                    _error!,
                                    key: const Key('joinError'),
                                    style: TextStyle(
                                      color: theme.colorScheme.error,
                                      fontSize: 13,
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ],
                        const SizedBox(height: 18),
                        FilledButton.icon(
                          key: const Key('joinButton'),
                          onPressed: widget.busy ? null : _submit,
                          icon: widget.busy
                              ? const SizedBox.square(
                                  dimension: 18,
                                  child: CircularProgressIndicator(
                                    strokeWidth: 2,
                                    color: Colors.white,
                                  ),
                                )
                              : const Icon(Icons.play_arrow_rounded),
                          label: Text(
                            widget.busy ? 'Bağlanıyor…' : 'Odaya katıl',
                            style: const TextStyle(
                              fontSize: 15,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
