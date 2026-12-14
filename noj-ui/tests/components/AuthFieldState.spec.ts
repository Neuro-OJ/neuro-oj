import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import TextInput from '~/components/auth/AuthTextInput.vue';
import PasswordField from '~/components/auth/AuthPasswordField.vue';
vi.stubGlobal('ref', ref);
const stubs = {
  UFormField: { name: 'UFormField', props: ['error', 'description'], template: '<div><slot /></div>' },
  UInput: { inheritAttrs: false, template: '<div><input v-bind="$attrs" /><slot name="trailing" /></div>' },
  UIcon: true,
};
for (const [name, component] of Object.entries({ TextInput, PasswordField })) {
  describe(`${name} 的默认与错误状态`, () => {
    it('空错误使用中性状态，校验错误原样显示，修正后恢复', async () => {
      const view = mount(component, {
        props: {
          id: 'field',
          label: '字段',
          modelValue: '',
          placeholder: '',
          autocomplete: 'off',
          disabled: false,
          error: '',
        },
        global: { stubs },
      });
      const field = () => view.getComponent({ name: 'UFormField' });
      expect(field().props('error')).toBeUndefined();
      await view.setProps({ error: '请输入内容' });
      expect(field().props('error')).toBe('请输入内容');
      await view.setProps({ error: '' });
      expect(field().props('error')).toBeUndefined();
    });
  });
}

it('密码要求独立于占位符，显示按钮可聚焦且不会提交表单', async () => {
  const view = mount(PasswordField, {
    props: {
      id: 'password',
      label: '密码',
      modelValue: '',
      placeholder: '请输入密码',
      description: '至少 8 位，需包含大小写字母和数字',
      autocomplete: 'new-password',
      disabled: false,
    },
    global: { stubs },
  });
  expect(view.getComponent({ name: 'UFormField' }).props('description')).toBe(view.props('description'));
  const input = view.get('input');
  const button = view.get('button');
  expect(input.attributes('placeholder')).toBe('请输入密码');
  expect(button.attributes('tabindex')).toBeUndefined();
  expect(button.element.disabled).toBe(false);
  expect(button.attributes('type')).toBe('button');
  expect(button.attributes('aria-label')).toBe('显示密码');
  await button.trigger('click');
  expect(input.attributes('type')).toBe('text');
  expect(button.attributes('aria-label')).toBe('隐藏密码');
  await button.trigger('click');
  expect(input.attributes('type')).toBe('password');
  await view.setProps({ disabled: true });
  expect(button.element.disabled).toBe(true);
  view.unmount();
});
