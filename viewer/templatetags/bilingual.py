from django import template

register = template.Library()


@register.simple_tag(takes_context=True)
def say(context, sk, en):
    """{% say 'Po slovensky' 'In English' %} by the `lang` of the page."""
    return en if context.get('lang') == 'en' else sk
