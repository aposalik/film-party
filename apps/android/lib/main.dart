import 'dart:ui';

import 'package:flutter/material.dart';

import 'app.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  final route = PlatformDispatcher.instance.defaultRouteName;
  final initialInvite = route.startsWith('watchtogether://') ? route : null;
  runApp(WatchTogetherApp(initialInvite: initialInvite));
}
